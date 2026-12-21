import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { Server } from 'socket.io';
import { RoomManager, normalizeRoomCode } from './rooms.js';
import {
  searchYouTube,
  resolveYouTubeLinks,
  suggestYouTube,
  discoverYouTube,
  getRelatedVideos,
  getVideoMeta,
  extractVideoId,
  DISCOVER_CATEGORIES,
} from './youtube.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const APK_PATH = path.resolve(__dirname, '../groic-debug.apk');
const GITHUB_REPO = process.env.GITHUB_REPO || 'ArthOfficial/groic-sync';
const FALLBACK_APK_URL = `https://github.com/${GITHUB_REPO}/releases/latest/download/groic-sync.apk`;

let releaseApkCache = { at: 0, data: null };

async function getLatestApkInfo() {
  if (fs.existsSync(APK_PATH)) {
    const stat = fs.statSync(APK_PATH);
    return {
      available: true,
      source: 'local',
      version: 'latest',
      sizeBytes: stat.size,
      url: '/download/groic.apk',
    };
  }

  if (releaseApkCache.data && Date.now() - releaseApkCache.at < 5 * 60_000) {
    return releaseApkCache.data;
  }

  try {
    const res = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`, {
      headers: {
        'User-Agent': 'groic-sync-server',
        Accept: 'application/vnd.github+json',
      },
      signal: AbortSignal.timeout(5000),
    });
    if (res.ok) {
      const release = await res.json();
      const asset = (release.assets || []).find((a) => a.name?.endsWith('.apk'));
      if (asset) {
        const info = {
          available: true,
          source: 'github-release',
          version: release.tag_name || 'latest',
          sizeBytes: Number(asset.size) || 0,
          url: '/download/groic.apk',
          directUrl: asset.browser_download_url || FALLBACK_APK_URL,
          publishedAt: release.published_at || null,
        };
        releaseApkCache = { at: Date.now(), data: info };
        return info;
      }
    }
  } catch {
    // Fall back to canonical latest release download redirect
  }

  const fallback = {
    available: true,
    source: 'github-redirect',
    version: 'latest',
    sizeBytes: 0,
    url: '/download/groic.apk',
    directUrl: FALLBACK_APK_URL,
  };
  releaseApkCache = { at: Date.now(), data: fallback };
  return fallback;
}

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const CORS_ORIGIN = process.env.CORS_ORIGIN
  ? process.env.CORS_ORIGIN.split(',').map((s) => s.trim()).filter(Boolean)
  : true;

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '100kb' }));

// Lightweight security & caching headers
app.use((req, res, next) => {
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

const server = http.createServer(app);
const io = new Server(server, {
  cors: {
    origin: CORS_ORIGIN,
    methods: ['GET', 'POST'],
  },
  pingInterval: 15_000,
  pingTimeout: 20_000,
});

const rooms = new RoomManager((room) => {
  io.to(room.code).emit('room:state', rooms.serializeRoom(room));
});

function broadcastRoom(room) {
  io.to(room.code).emit('room:state', rooms.serializeRoom(room));
}

function getRecentTrackIds(room, extraId = null) {
  const set = new Set();
  if (extraId) set.add(extraId);
  if (room.currentTrack?.id) set.add(room.currentTrack.id);
  for (const h of room.history.slice(-15)) set.add(h.id);
  for (const q of room.queue) set.add(q.id);
  return set;
}

async function pickRecommendedForTrack(room, baseTrack) {
  if (!baseTrack?.id) return null;
  const excludeIds = getRecentTrackIds(room, baseTrack.id);

  // 1. Primary: real YouTube watch-page recommendations for the CURRENT track
  try {
    const related = await getRelatedVideos(baseTrack.id, 12);
    const fresh = related.find((r) => !excludeIds.has(r.id));
    if (fresh) return fresh;
    if (related[0] && related[0].id !== baseTrack.id) return related[0];
  } catch {
    // Fall through to search fallback
  }

  // 2. Fallback: YouTube search based on current track's artist/title so Autoplay NEVER stalls
  try {
    const cleanTitle = String(baseTrack.title || '').replace(/[\(\[\|].*?[\)\]]/g, ' ').trim();
    const query = `${baseTrack.channel || ''} ${cleanTitle}`.trim().slice(0, 80);
    if (query) {
      const results = await searchYouTube(query, 10, { filter: 'songs' });
      const fresh = results.find((r) => !excludeIds.has(r.id));
      if (fresh) return fresh;
    }
  } catch {
    // ignore
  }

  return null;
}

function prefetchAutoNext(room) {
  if (!room || !room.currentTrack) return;
  const trackSnapshot = { ...room.currentTrack };
  const trackUid = trackSnapshot.uid;

  pickRecommendedForTrack(room, trackSnapshot)
    .then((rec) => {
      if (!rec) return;
      if (rooms.setUpNextAuto(room, trackUid, rec)) {
        broadcastRoom(room);
      }
    })
    .catch(() => {});
}

async function advanceWithAutoplay(room, clientId, { fromEnded = false, endedTrackUid = null } = {}) {
  if (!room || !room.currentTrack) return { ignored: true };

  const currentUid = room.currentTrack.uid;
  if (fromEnded && endedTrackUid && currentUid !== endedTrackUid) {
    return { ignored: true };
  }
  if (room.advancingUid === currentUid) {
    return { ignored: true };
  }
  room.advancingUid = currentUid;

  const finishedTrack = { ...room.currentTrack };
  const prefetchedAuto = room.upNextAuto ? { ...room.upNextAuto } : null;

  const res = rooms.nextTrack(room, clientId, {
    fromEnded,
    endedTrackUid: currentUid,
  });
  if (res.ignored || res.error) {
    room.advancingUid = null;
    return res;
  }

  // If queue became empty and Autoplay is ON (or user explicitly tapped Next), play recommended track for the CURRENT finished song!
  const shouldAutoPlay = !room.currentTrack && (room.autoplay || !fromEnded);
  if (shouldAutoPlay) {
    const candidate = prefetchedAuto || (await pickRecommendedForTrack(room, finishedTrack));
    if (candidate && !room.currentTrack) {
      rooms.playAutoRelated(room, candidate);
    }
  }

  broadcastRoom(room);
  if (room.currentTrack) {
    prefetchAutoNext(room);
  }
  return { room };
}

function getLocalNetworkUrls(port) {
  const urls = [];
  const interfaces = os.networkInterfaces();
  for (const entries of Object.values(interfaces)) {
    if (!entries) continue;
    for (const info of entries) {
      if (info.family === 'IPv4' && !info.internal && !info.address.startsWith('169.254.')) {
        urls.push(`http://${info.address}:${port}`);
      }
    }
  }
  return urls;
}

// --- REST API ---

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    rooms: rooms.getRoomCount(),
    uptimeSec: Math.round(process.uptime()),
    serverTime: Date.now(),
  });
});

app.get('/api/network', (req, res) => {
  const actualPort = server.address()?.port || PORT;
  res.json({
    port: actualPort,
    lanUrls: getLocalNetworkUrls(actualPort),
    origin: `${req.protocol}://${req.get('host')}`,
  });
});

app.get('/api/apk', async (_req, res) => {
  const info = await getLatestApkInfo();
  res.json(info);
});

app.get('/download/groic.apk', async (_req, res) => {
  if (fs.existsSync(APK_PATH)) {
    res.setHeader('Content-Type', 'application/vnd.android.package-archive');
    res.setHeader('Content-Disposition', 'attachment; filename="groic-sync.apk"');
    return res.sendFile(APK_PATH);
  }
  const info = await getLatestApkInfo();
  return res.redirect(302, info.directUrl || FALLBACK_APK_URL);
});

app.get('/api/rooms/preview', (req, res) => {
  const rawCodes = String(req.query.codes || '')
    .split(',')
    .map((c) => normalizeRoomCode(c))
    .filter(Boolean)
    .slice(0, 8);

  const previews = [];
  for (const code of rawCodes) {
    const room = rooms.getRoom(code);
    if (!room) continue;
    const memberCount = rooms.getOnlineMemberCount(room);
    // Only return rooms that are currently active with at least 1 listener inside
    if (memberCount <= 0) continue;
    previews.push({
      exists: true,
      code: room.code,
      name: room.name,
      memberCount,
      controlMode: room.controlMode,
      isPlaying: Boolean(room.currentTrack && room.playback.isPlaying),
      currentTrack: room.currentTrack
        ? {
            id: room.currentTrack.id,
            title: room.currentTrack.title,
            channel: room.currentTrack.channel,
            thumbnail: room.currentTrack.thumbnail,
          }
        : null,
    });
  }
  res.json({ rooms: previews });
});

app.get('/api/room/:code', (req, res) => {
  const room = rooms.getRoom(req.params.code);
  if (!room) {
    return res.status(404).json({ exists: false });
  }
  return res.json({
    exists: true,
    code: room.code,
    name: room.name,
    memberCount: rooms.getOnlineMemberCount(room),
    controlMode: room.controlMode,
    isPlaying: Boolean(room.currentTrack && room.playback.isPlaying),
    currentTrack: room.currentTrack
      ? {
          id: room.currentTrack.id,
          title: room.currentTrack.title,
          channel: room.currentTrack.channel,
          thumbnail: room.currentTrack.thumbnail,
        }
      : null,
  });
});

app.get('/api/search', async (req, res) => {
  const q = String(req.query.q || '').trim();
  const filter = ['all', 'songs', 'official'].includes(String(req.query.filter))
    ? String(req.query.filter)
    : 'all';
  if (!q) {
    return res.json({ query: '', items: [] });
  }
  if (q.length > 2000) {
    return res.status(400).json({ error: 'Search query too long' });
  }

  try {
    const resolved = await resolveYouTubeLinks(q);
    if (resolved && resolved.items.length > 0) {
      return res.json({
        query: q,
        filter,
        isDirectLink: true,
        isPlaylist: Boolean(resolved.isPlaylist),
        playlistTitle: resolved.playlistTitle || '',
        items: resolved.items,
      });
    }
    const items = await searchYouTube(q, 18, { filter });
    res.json({ query: q, filter, isDirectLink: false, isPlaylist: false, items });
  } catch (err) {
    console.error('[search] failed:', err?.message || err);
    const directId = extractVideoId(q);
    if (directId) {
      const meta = await getVideoMeta(directId);
      return res.json({ query: q, isDirectLink: true, isPlaylist: false, items: [meta] });
    }
    res.status(502).json({
      error: 'YouTube search is temporarily unavailable. You can still paste any YouTube link directly.',
    });
  }
});

app.get('/api/suggest', async (req, res) => {
  const q = String(req.query.q || '').trim();
  if (q.length < 2) return res.json({ suggestions: [] });
  try {
    const suggestions = await suggestYouTube(q);
    res.json({ suggestions });
  } catch {
    res.json({ suggestions: [] });
  }
});

app.get('/api/discover', async (req, res) => {
  const category = String(req.query.category || 'trending').trim();
  try {
    const items = await discoverYouTube(category, 16);
    const categories = Object.entries(DISCOVER_CATEGORIES).map(([id, cfg]) => ({
      id,
      label: cfg.label,
    }));
    res.json({ category, categories, items });
  } catch (err) {
    console.error('[discover] failed:', err?.message || err);
    res.status(502).json({ error: 'Could not load YouTube home feed right now.', items: [] });
  }
});

app.get('/api/related', async (req, res) => {
  const id = String(req.query.id || '').trim();
  if (!/^[a-zA-Z0-9_-]{11}$/.test(id)) {
    return res.json({ items: [] });
  }
  try {
    const items = await getRelatedVideos(id, 10);
    res.json({ id, items });
  } catch {
    res.json({ id, items: [] });
  }
});

// Serve static PWA files (always revalidate so Android WebView & browsers get deploys immediately)
app.use(
  express.static(PUBLIC_DIR, {
    etag: true,
    maxAge: 0,
    setHeaders: (res) => {
      res.setHeader('Cache-Control', 'no-cache');
    },
  })
);

// SPA fallback for direct room links like /r/K7M4PX
app.get(['/r/:code', '/room/:code'], (_req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

// --- Socket.IO Real-Time Sync ---

io.on('connection', (socket) => {
  let activeCode = null;
  let activeClientId = null;

  const requireContext = () => {
    if (!activeCode || !activeClientId) return null;
    const room = rooms.getRoom(activeCode);
    if (!room) return null;
    return { room, clientId: activeClientId };
  };

  socket.on('clock:ping', (clientSentAt, ack) => {
    if (typeof ack === 'function') {
      ack({ serverTime: Date.now(), clientSentAt });
    }
  });

  socket.on('room:create', (payload, ack) => {
    const clientId = String(payload?.clientId || '').trim();
    if (!clientId) {
      return ack?.({ error: 'Missing client ID' });
    }

    if (activeCode) {
      socket.leave(activeCode);
      const prev = rooms.leaveBySocket(socket.id, { immediate: true });
      if (prev) broadcastRoom(prev);
    }

    const room = rooms.createRoom({
      name: payload?.roomName,
      hostClientId: clientId,
      hostSocketId: socket.id,
      hostName: payload?.userName,
      controlMode: payload?.controlMode,
    });

    activeCode = room.code;
    activeClientId = clientId;
    socket.join(room.code);

    const state = rooms.serializeRoom(room);
    ack?.({ ok: true, state });
  });

  socket.on('room:join', (payload, ack) => {
    const code = normalizeRoomCode(payload?.code);
    const clientId = String(payload?.clientId || '').trim();
    if (!code || !clientId) {
      return ack?.({ error: 'Enter a valid room code' });
    }

    if (activeCode && activeCode !== code) {
      socket.leave(activeCode);
      const prev = rooms.leaveBySocket(socket.id, { immediate: true });
      if (prev) broadcastRoom(prev);
    }

    const room = rooms.joinRoom({
      code,
      clientId,
      socketId: socket.id,
      name: payload?.userName,
    });

    if (!room) {
      return ack?.({ error: `Room "${code}" was not found. Check the code or create a new room.` });
    }

    activeCode = room.code;
    activeClientId = clientId;
    socket.join(room.code);

    const state = rooms.serializeRoom(room);
    ack?.({ ok: true, state });
    socket.to(room.code).emit('room:state', state);
  });

  socket.on('room:leave', (_payload, ack) => {
    if (activeCode) {
      socket.leave(activeCode);
      const prev = rooms.leaveBySocket(socket.id, { immediate: true });
      activeCode = null;
      if (prev) broadcastRoom(prev);
    }
    ack?.({ ok: true });
  });

  socket.on('room:sync', (ack) => {
    const ctx = requireContext();
    if (!ctx) return ack?.({ error: 'Not in a room' });
    ack?.({ ok: true, state: rooms.serializeRoom(ctx.room) });
  });

  socket.on('member:rtt', (rttMs) => {
    const ctx = requireContext();
    if (!ctx) return;
    rooms.updateMemberRtt(ctx.room, ctx.clientId, rttMs);
  });

  socket.on('queue:play-now', (payload, ack) => {
    const ctx = requireContext();
    if (!ctx) return ack?.({ error: 'Not in a room' });
    const res = rooms.playNow(ctx.room, payload?.track, ctx.clientId);
    if (res.error) return ack?.({ error: res.error });
    broadcastRoom(ctx.room);
    prefetchAutoNext(ctx.room);
    ack?.({ ok: true });
  });

  socket.on('queue:add', (payload, ack) => {
    const ctx = requireContext();
    if (!ctx) return ack?.({ error: 'Not in a room' });
    const res = rooms.enqueueTrack(ctx.room, payload?.track, ctx.clientId, {
      playNext: Boolean(payload?.playNext),
    });
    if (res.error) return ack?.({ error: res.error });
    broadcastRoom(ctx.room);
    if (res.mode === 'playing') prefetchAutoNext(ctx.room);
    if (res.mode === 'suggested' && res.suggestion) {
      const member = ctx.room.members.get(ctx.clientId);
      io.to(ctx.room.code).emit('room:suggestion-alert', {
        track: res.suggestion,
        by: member?.name || 'Someone',
        clientId: ctx.clientId,
        roomName: ctx.room.name,
      });
    }
    ack?.({ ok: true, mode: res.mode });
  });

  socket.on('queue:add-batch', (payload, ack) => {
    const ctx = requireContext();
    if (!ctx) return ack?.({ error: 'Not in a room' });
    const res = rooms.addBatch(ctx.room, payload?.tracks, ctx.clientId, {
      playNow: Boolean(payload?.playNow),
    });
    if (res.error) return ack?.({ error: res.error });
    broadcastRoom(ctx.room);
    if (res.mode === 'playing') prefetchAutoNext(ctx.room);
    if (res.mode === 'suggested' && res.suggestion) {
      const member = ctx.room.members.get(ctx.clientId);
      io.to(ctx.room.code).emit('room:suggestion-alert', {
        track: res.suggestion,
        by: member?.name || 'Someone',
        clientId: ctx.clientId,
        roomName: ctx.room.name,
      });
    }
    ack?.({ ok: true, mode: res.mode, count: res.count || 1 });
  });

  socket.on('queue:play-item', (payload, ack) => {
    const ctx = requireContext();
    if (!ctx) return ack?.({ error: 'Not in a room' });
    const res = rooms.playFromQueue(ctx.room, payload?.uid, ctx.clientId);
    if (res.error) return ack?.({ error: res.error });
    broadcastRoom(ctx.room);
    prefetchAutoNext(ctx.room);
    ack?.({ ok: true });
  });

  socket.on('queue:remove', (payload, ack) => {
    const ctx = requireContext();
    if (!ctx) return ack?.({ error: 'Not in a room' });
    const res = rooms.removeQueueItem(ctx.room, payload?.uid, ctx.clientId);
    if (res.error) return ack?.({ error: res.error });
    broadcastRoom(ctx.room);
    ack?.({ ok: true });
  });

  socket.on('queue:move', (payload, ack) => {
    const ctx = requireContext();
    if (!ctx) return ack?.({ error: 'Not in a room' });
    const res = rooms.moveQueueItem(ctx.room, payload?.uid, payload?.direction, ctx.clientId);
    if (res.error) return ack?.({ error: res.error });
    broadcastRoom(ctx.room);
    ack?.({ ok: true });
  });

  socket.on('queue:clear', (_payload, ack) => {
    const ctx = requireContext();
    if (!ctx) return ack?.({ error: 'Not in a room' });
    const res = rooms.clearQueue(ctx.room, ctx.clientId);
    if (res.error) return ack?.({ error: res.error });
    broadcastRoom(ctx.room);
    ack?.({ ok: true });
  });

  socket.on('suggestion:approve', (payload, ack) => {
    const ctx = requireContext();
    if (!ctx) return ack?.({ error: 'Not in a room' });
    const res = rooms.approveSuggestion(ctx.room, payload?.uid, ctx.clientId, {
      playNow: Boolean(payload?.playNow),
    });
    if (res.error) return ack?.({ error: res.error });
    broadcastRoom(ctx.room);
    ack?.({ ok: true });
  });

  socket.on('suggestion:dismiss', (payload, ack) => {
    const ctx = requireContext();
    if (!ctx) return ack?.({ error: 'Not in a room' });
    const res = rooms.dismissSuggestion(ctx.room, payload?.uid, ctx.clientId);
    if (res.error) return ack?.({ error: res.error });
    broadcastRoom(ctx.room);
    ack?.({ ok: true });
  });

  socket.on('player:play', (payload, ack) => {
    const ctx = requireContext();
    if (!ctx) return ack?.({ error: 'Not in a room' });
    const res = rooms.setPlaybackState(
      ctx.room,
      { isPlaying: true, position: payload?.position },
      ctx.clientId
    );
    if (res.error) return ack?.({ error: res.error });
    broadcastRoom(ctx.room);
    ack?.({ ok: true });
  });

  socket.on('player:pause', (payload, ack) => {
    const ctx = requireContext();
    if (!ctx) return ack?.({ error: 'Not in a room' });
    const res = rooms.setPlaybackState(
      ctx.room,
      { isPlaying: false, position: payload?.position },
      ctx.clientId
    );
    if (res.error) return ack?.({ error: res.error });
    broadcastRoom(ctx.room);
    ack?.({ ok: true });
  });

  socket.on('player:seek', (payload, ack) => {
    const ctx = requireContext();
    if (!ctx) return ack?.({ error: 'Not in a room' });
    const res = rooms.seek(ctx.room, payload?.position, ctx.clientId);
    if (res.error) return ack?.({ error: res.error });
    broadcastRoom(ctx.room);
    ack?.({ ok: true });
  });

  socket.on('player:rate', (payload, ack) => {
    const ctx = requireContext();
    if (!ctx) return ack?.({ error: 'Not in a room' });
    const res = rooms.setPlaybackRate(ctx.room, payload?.rate, ctx.clientId);
    if (res.error) return ack?.({ error: res.error });
    broadcastRoom(ctx.room);
    ack?.({ ok: true });
  });

  socket.on('player:next', async (_payload, ack) => {
    const ctx = requireContext();
    if (!ctx) return ack?.({ error: 'Not in a room' });
    const res = await advanceWithAutoplay(ctx.room, ctx.clientId, { fromEnded: false });
    if (res.error) return ack?.({ error: res.error });
    ack?.({ ok: true });
  });

  socket.on('player:prev', (_payload, ack) => {
    const ctx = requireContext();
    if (!ctx) return ack?.({ error: 'Not in a room' });
    const res = rooms.prevTrack(ctx.room, ctx.clientId);
    if (res.error) return ack?.({ error: res.error });
    broadcastRoom(ctx.room);
    if (res.action === 'previous') prefetchAutoNext(ctx.room);
    ack?.({ ok: true, action: res.action });
  });

  socket.on('player:duration', (payload) => {
    const ctx = requireContext();
    if (!ctx) return;
    rooms.updateTrackDuration(ctx.room, payload?.trackUid, payload?.durationSec);
  });

  socket.on('player:ended', async (payload) => {
    const ctx = requireContext();
    if (!ctx || !ctx.room.currentTrack) return;

    // Allow host/controller immediately, OR any room member once server clock is near track end
    const isController = rooms.canControl(ctx.room, ctx.clientId);
    const dur = ctx.room.currentTrack.durationSec || 0;
    const livePos = rooms.getLivePosition(ctx.room);
    const nearEnd = dur === 0 || livePos >= dur - 12;

    if (!isController && !nearEnd) return;
    await advanceWithAutoplay(ctx.room, ctx.room.hostId, {
      fromEnded: true,
      endedTrackUid: payload?.trackUid,
    });
  });

  socket.on('room:autoplay', (payload, ack) => {
    const ctx = requireContext();
    if (!ctx) return ack?.({ error: 'Not in a room' });
    const res = rooms.setAutoplay(ctx.room, payload?.enabled, ctx.clientId);
    if (res.error) return ack?.({ error: res.error });
    broadcastRoom(ctx.room);
    if (ctx.room.autoplay && ctx.room.currentTrack && !ctx.room.upNextAuto) {
      prefetchAutoNext(ctx.room);
    }
    ack?.({ ok: true });
  });

  socket.on('room:control-mode', (payload, ack) => {
    const ctx = requireContext();
    if (!ctx) return ack?.({ error: 'Not in a room' });
    const res = rooms.setControlMode(ctx.room, payload?.mode, ctx.clientId);
    if (res.error) return ack?.({ error: res.error });
    broadcastRoom(ctx.room);
    ack?.({ ok: true });
  });

  socket.on('room:loop-mode', (payload, ack) => {
    const ctx = requireContext();
    if (!ctx) return ack?.({ error: 'Not in a room' });
    const res = rooms.setLoopMode(ctx.room, payload?.mode, ctx.clientId);
    if (res.error) return ack?.({ error: res.error });
    broadcastRoom(ctx.room);
    ack?.({ ok: true });
  });

  socket.on('room:transfer-host', (payload, ack) => {
    const ctx = requireContext();
    if (!ctx) return ack?.({ error: 'Not in a room' });
    const res = rooms.transferHost(ctx.room, payload?.targetClientId, ctx.clientId);
    if (res.error) return ack?.({ error: res.error });
    broadcastRoom(ctx.room);
    ack?.({ ok: true });
  });

  socket.on('chat:send', (payload, ack) => {
    const ctx = requireContext();
    if (!ctx) return ack?.({ error: 'Not in a room' });
    const msg = rooms.addChatMessage(ctx.room, ctx.clientId, payload?.text);
    if (!msg) return ack?.({ error: 'Empty message' });
    io.to(ctx.room.code).emit('chat:message', msg);
    ack?.({ ok: true });
  });

  socket.on('chat:react', (payload) => {
    const ctx = requireContext();
    if (!ctx) return;
    const allowed = [
      '👍', '❤️', '🔥', '😍', '😂', '🙌', '😭', '🎵',
      '⚡', '💯', '🤯', '👏', '✨', '💃', '🫶', '🥹', '🫡',
    ];
    const emoji = allowed.includes(payload?.emoji) ? payload.emoji : null;
    if (!emoji) return;
    const member = ctx.room.members.get(ctx.clientId);
    io.to(ctx.room.code).emit('chat:reaction', {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      emoji,
      sender: member?.name || 'Someone',
      color: member?.color || '#ff5a36',
      clientId: ctx.clientId,
    });
  });

  socket.on('disconnect', () => {
    const room = rooms.leaveBySocket(socket.id, { immediate: false });
    if (room) broadcastRoom(room);
  });
});

// Lightweight heartbeat every 5s + server-side auto-advance fallback (works even if phones are locked!)
const syncInterval = setInterval(() => {
  const now = Date.now();
  for (const room of rooms.getActivePlayingRooms()) {
    const livePos = rooms.getLivePosition(room, now);
    const dur = room.currentTrack?.durationSec || 0;

    // Server-side safety net: if track reached end + 2s and no client fired ended yet, advance automatically
    if (dur >= 10 && livePos >= dur + 2 && room.advancingUid !== room.currentTrack.uid) {
      advanceWithAutoplay(room, room.hostId, {
        fromEnded: true,
        endedTrackUid: room.currentTrack.uid,
      }).catch(() => {});
      continue;
    }

    io.to(room.code).emit('player:tick', {
      seq: room.seq,
      serverTime: now,
      trackUid: room.currentTrack?.uid || null,
      playback: {
        ...room.playback,
        livePosition: livePos,
      },
    });
  }
}, 5000);

const cleanupInterval = setInterval(() => {
  rooms.cleanupEmptyRooms();
}, 60_000);

export function startServer(port = PORT, host = HOST) {
  return new Promise((resolve) => {
    server.listen(port, host, () => {
      const actualPort = server.address()?.port || port;
      const lanUrls = getLocalNetworkUrls(actualPort);
      console.log(`\n  Groic Sync running on:`);
      console.log(`  - Local:   http://localhost:${actualPort}`);
      for (const u of lanUrls) {
        console.log(`  - Network: ${u}  (open on your phone!)`);
      }
      console.log('');
      resolve({ server, port: actualPort });
    });
  });
}

export function stopServer() {
  clearInterval(syncInterval);
  clearInterval(cleanupInterval);
  io.close();
  return new Promise((resolve) => server.close(() => resolve()));
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  startServer();
}
