const CACHE_MAX = 250;
const SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;
const DISCOVER_CACHE_TTL_MS = 20 * 60 * 1000;
const cache = new Map();

const YT_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept-Language': 'en-IN,en;q=0.9',
};

export const DISCOVER_CATEGORIES = {
  trending: { label: 'Trending', query: 'top trending music videos official song' },
  bollywood: { label: 'Bollywood', query: 'latest bollywood hit songs official video' },
  punjabi: { label: 'Punjabi', query: 'latest punjabi hit songs official video' },
  english: { label: 'English Pop', query: 'top english pop hits official music video' },
  hiphop: { label: 'Hip-Hop', query: 'hip hop rap hit songs official video' },
  lofi: { label: 'Lo-Fi Chill', query: 'lofi chill beats study music' },
  retro: { label: '90s & Retro', query: '90s evergreen hit songs official video' },
  phonk: { label: 'Phonk', query: 'phonk drift gym music mix' },
};

function getCached(key, ttlMs = SEARCH_CACHE_TTL_MS) {
  const entry = cache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at > ttlMs) {
    cache.delete(key);
    return null;
  }
  return entry.data;
}

function setCached(key, data) {
  if (cache.size >= CACHE_MAX) {
    const oldestKey = cache.keys().next().value;
    cache.delete(oldestKey);
  }
  cache.set(key, { data, at: Date.now() });
}

export function parseStartTime(raw) {
  if (raw == null || raw === '') return 0;
  const str = String(raw).trim().toLowerCase();
  if (/^\d+$/.test(str)) return Number(str);
  if (/^\d+s$/.test(str)) return Number(str.slice(0, -1));
  const match = str.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s?)?$/);
  if (match && (match[1] || match[2] || match[3])) {
    const h = Number(match[1] || 0);
    const m = Number(match[2] || 0);
    const s = Number(match[3] || 0);
    return h * 3600 + m * 60 + s;
  }
  return 0;
}

export function extractYouTubeLinkInfo(rawInput) {
  if (!rawInput || typeof rawInput !== 'string') return null;
  const input = rawInput.trim();

  if (/^[a-zA-Z0-9_-]{11}$/.test(input)) {
    return { videoId: input, startSeconds: 0, playlistId: null };
  }

  try {
    const normalized = /^https?:\/\//i.test(input) ? input : `https://${input}`;
    const url = new URL(normalized);
    const host = url.hostname.replace(/^www\./i, '').toLowerCase();

    const startSeconds = parseStartTime(url.searchParams.get('t') || url.searchParams.get('start'));
    const rawList = url.searchParams.get('list');
    const playlistId = rawList && /^[a-zA-Z0-9_-]{10,64}$/.test(rawList) ? rawList : null;

    if (host === 'youtu.be') {
      const id = url.pathname.split('/').filter(Boolean)[0];
      if (id && /^[a-zA-Z0-9_-]{11}$/.test(id)) {
        return { videoId: id, startSeconds, playlistId };
      }
      return null;
    }

    if (
      host === 'youtube.com' ||
      host === 'm.youtube.com' ||
      host === 'music.youtube.com' ||
      host === 'youtube-nocookie.com'
    ) {
      const parts = url.pathname.split('/').filter(Boolean);
      const v = url.searchParams.get('v');
      if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) {
        return { videoId: v, startSeconds, playlistId };
      }

      if (['embed', 'shorts', 'live', 'v'].includes(parts[0]) && parts[1]) {
        if (/^[a-zA-Z0-9_-]{11}$/.test(parts[1])) {
          return { videoId: parts[1], startSeconds, playlistId };
        }
      }

      if (parts[0] === 'playlist' && playlistId) {
        return { videoId: null, startSeconds: 0, playlistId };
      }
    }
  } catch {
    return null;
  }

  return null;
}

export function extractVideoId(rawInput) {
  return extractYouTubeLinkInfo(rawInput)?.videoId || null;
}

export function extractAllYouTubeLinks(rawText) {
  if (!rawText || typeof rawText !== 'string') return [];
  const tokens = rawText
    .split(/[\s,\n\r]+/)
    .map((t) => t.trim())
    .filter(Boolean);
  const links = [];
  for (const token of tokens) {
    const info = extractYouTubeLinkInfo(token);
    if (info && (info.videoId || info.playlistId)) {
      links.push(info);
    }
  }
  return links;
}

export function formatDuration(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  if (!total) return 'LIVE';
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const paddedSecs = String(secs).padStart(2, '0');
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${paddedSecs}`;
  }
  return `${mins}:${paddedSecs}`;
}

export function parseDurationText(text) {
  if (!text || typeof text !== 'string') return 0;
  const clean = text.trim();
  if (!/^\d+(:\d{1,2}){1,2}$/.test(clean)) return 0;
  const parts = clean.split(':').map((n) => Number(n));
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  return 0;
}

function extractText(field) {
  if (!field) return '';
  if (typeof field === 'string') return field.trim();
  if (typeof field.simpleText === 'string') return field.simpleText.trim();
  if (typeof field.content === 'string') return field.content.trim();
  if (Array.isArray(field.runs)) {
    return field.runs
      .map((r) => (typeof r?.text === 'string' ? r.text : ''))
      .join('')
      .trim();
  }
  return '';
}

function extractInitialDataJson(html) {
  const markers = [
    'var ytInitialData = ',
    'window["ytInitialData"] = ',
    'ytInitialData = ',
  ];

  for (const marker of markers) {
    const startIdx = html.indexOf(marker);
    if (startIdx === -1) continue;
    const jsonStart = html.indexOf('{', startIdx + marker.length - 1);
    if (jsonStart === -1) continue;

    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = jsonStart; i < html.length; i++) {
      const ch = html[i];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (ch === '"') {
        inString = true;
      } else if (ch === '{') {
        depth++;
      } else if (ch === '}') {
        depth--;
        if (depth === 0) {
          return JSON.parse(html.slice(jsonStart, i + 1));
        }
      }
    }
  }
  return null;
}

function normalizeRenderer(vr) {
  if (!vr || typeof vr !== 'object') return null;
  const id = typeof vr.videoId === 'string' ? vr.videoId.trim() : '';
  if (!/^[a-zA-Z0-9_-]{11}$/.test(id)) return null;

  const title = extractText(vr.title);
  if (!title) return null;

  const channel =
    extractText(vr.ownerText) ||
    extractText(vr.longBylineText) ||
    extractText(vr.shortBylineText) ||
    'YouTube';

  const durationText = extractText(vr.lengthText);
  const durationSec = parseDurationText(durationText);
  const viewText = extractText(vr.shortViewCountText) || extractText(vr.viewCountText);

  const thumbs = vr.thumbnail?.thumbnails;
  const bestThumb =
    (Array.isArray(thumbs) && thumbs.length > 0 && thumbs[thumbs.length - 1]?.url) ||
    `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;

  return {
    id,
    title,
    channel,
    durationSec,
    durationText: durationText || (durationSec > 0 ? formatDuration(durationSec) : 'LIVE'),
    viewsText: viewText,
    thumbnail: bestThumb.startsWith('//') ? `https:${bestThumb}` : bestThumb,
  };
}

function normalizeLockup(lockup) {
  if (!lockup || typeof lockup !== 'object') return null;
  const id = typeof lockup.contentId === 'string' ? lockup.contentId.trim() : '';
  if (!/^[a-zA-Z0-9_-]{11}$/.test(id)) return null;

  const meta = lockup.metadata?.lockupMetadataViewModel;
  const title = extractText(meta?.title);
  if (!title) return null;

  const rows = meta?.metadata?.contentMetadataViewModel?.metadataRows || [];
  const channel = extractText(rows[0]?.metadataParts?.[0]?.text) || 'YouTube';
  const viewsText = extractText(rows[1]?.metadataParts?.[0]?.text) || '';

  let durationText = '';
  const overlays = lockup.contentImage?.thumbnailViewModel?.overlays || [];
  for (const ov of overlays) {
    const badges = ov?.thumbnailOverlayBadgeViewModel?.thumbnailBadges || [];
    for (const b of badges) {
      const t = extractText(b?.thumbnailBadgeViewModel?.text);
      if (t && /^\d+(:\d{1,2}){1,2}$/.test(t)) {
        durationText = t;
        break;
      }
    }
  }
  const durationSec = parseDurationText(durationText);

  return {
    id,
    title,
    channel,
    durationSec,
    durationText: durationText || (durationSec > 0 ? formatDuration(durationSec) : ''),
    viewsText,
    thumbnail: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
  };
}

function extractPrimarySearchResults(initialData, limit) {
  const out = [];
  const seen = new Set();

  const sections =
    initialData?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer
      ?.contents || [];

  for (const section of sections) {
    const items = section?.itemSectionRenderer?.contents || [];
    for (const entry of items) {
      if (out.length >= limit) return out;
      const item =
        normalizeRenderer(entry?.videoRenderer) ||
        normalizeLockup(entry?.lockupViewModel);
      if (item && !seen.has(item.id)) {
        seen.add(item.id);
        out.push(item);
      }
    }
  }

  return out;
}

function collectFallbackRenderers(node, out, seen, limit) {
  if (!node || typeof node !== 'object' || out.length >= limit) return;

  if (Array.isArray(node)) {
    for (const item of node) {
      if (out.length >= limit) break;
      collectFallbackRenderers(item, out, seen, limit);
    }
    return;
  }

  const candidate =
    normalizeRenderer(node.videoRenderer) ||
    normalizeRenderer(node.compactVideoRenderer) ||
    normalizeLockup(node.lockupViewModel);

  if (candidate && !seen.has(candidate.id)) {
    seen.add(candidate.id);
    out.push(candidate);
    return;
  }

  for (const val of Object.values(node)) {
    if (out.length >= limit) break;
    if (val && typeof val === 'object') {
      collectFallbackRenderers(val, out, seen, limit);
    }
  }
}

async function fetchOEmbedMeta(videoId) {
  const endpoint = `https://www.youtube.com/oembed?url=${encodeURIComponent(
    `https://www.youtube.com/watch?v=${videoId}`
  )}&format=json`;
  const res = await fetch(endpoint, {
    headers: YT_HEADERS,
    signal: AbortSignal.timeout(6000),
  });
  if (!res.ok) throw new Error(`oEmbed failed: ${res.status}`);
  const data = await res.json();
  return {
    id: videoId,
    title: String(data.title || 'YouTube Video').trim(),
    channel: String(data.author_name || 'YouTube').trim(),
    durationSec: 0,
    durationText: '',
    viewsText: '',
    thumbnail: data.thumbnail_url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
  };
}

export async function getVideoMeta(videoId) {
  const cacheKey = `vid:${videoId}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  try {
    const meta = await fetchOEmbedMeta(videoId);
    setCached(cacheKey, meta);
    return meta;
  } catch {
    return {
      id: videoId,
      title: `YouTube Video (${videoId})`,
      channel: 'YouTube',
      durationSec: 0,
      durationText: '',
      viewsText: '',
      thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    };
  }
}

export async function getPlaylistTracks(playlistId, limit = 30) {
  if (!/^[a-zA-Z0-9_-]{10,64}$/.test(String(playlistId || ''))) {
    return { title: 'YouTube Playlist', items: [] };
  }
  const cacheKey = `pl:${playlistId}:${limit}`;
  const cached = getCached(cacheKey, DISCOVER_CACHE_TTL_MS);
  if (cached) return cached;

  const url = `https://www.youtube.com/playlist?list=${encodeURIComponent(playlistId)}&hl=en`;
  const res = await fetch(url, {
    headers: YT_HEADERS,
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Playlist HTTP ${res.status}`);

  const html = await res.text();
  const initialData = extractInitialDataJson(html);
  if (!initialData) throw new Error('Could not parse YouTube playlist');

  const playlistTitle =
    extractText(initialData?.metadata?.playlistMetadataRenderer?.title) ||
    extractText(initialData?.header?.playlistHeaderRenderer?.title) ||
    'YouTube Playlist';

  const items = [];
  const seen = new Set();

  function walkPlaylist(node) {
    if (!node || typeof node !== 'object' || items.length >= limit) return;
    if (Array.isArray(node)) {
      for (const el of node) {
        if (items.length >= limit) break;
        walkPlaylist(el);
      }
      return;
    }
    if (node.playlistVideoRenderer) {
      const pvr = node.playlistVideoRenderer;
      const id = typeof pvr.videoId === 'string' ? pvr.videoId.trim() : '';
      const title = extractText(pvr.title);
      if (/^[a-zA-Z0-9_-]{11}$/.test(id) && title && !seen.has(id)) {
        seen.add(id);
        const channel = extractText(pvr.shortBylineText) || 'YouTube';
        const durationText = extractText(pvr.lengthText);
        const durationSec = Number(pvr.lengthSeconds) || parseDurationText(durationText);
        const thumbs = pvr.thumbnail?.thumbnails;
        const bestThumb =
          (Array.isArray(thumbs) && thumbs.length > 0 && thumbs[thumbs.length - 1]?.url) ||
          `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
        items.push({
          id,
          title,
          channel,
          durationSec,
          durationText: durationText || (durationSec > 0 ? formatDuration(durationSec) : ''),
          viewsText: '',
          thumbnail: bestThumb.startsWith('//') ? `https:${bestThumb}` : bestThumb,
        });
      }
      return;
    }
    for (const val of Object.values(node)) {
      if (items.length >= limit) break;
      if (val && typeof val === 'object') walkPlaylist(val);
    }
  }

  walkPlaylist(initialData);
  const result = { title: playlistTitle, items };
  setCached(cacheKey, result);
  return result;
}

export async function resolveYouTubeLinks(rawInput) {
  const links = extractAllYouTubeLinks(rawInput);
  if (!links.length) return null;

  // Pure playlist link (or single link with explicit playlist?list=...)
  if (links.length === 1 && !links[0].videoId && links[0].playlistId) {
    const pl = await getPlaylistTracks(links[0].playlistId, 30);
    return {
      isPlaylist: true,
      playlistTitle: pl.title,
      items: pl.items,
    };
  }

  // Single video link that also contains a playlist (?v=...&list=...)
  if (links.length === 1 && links[0].videoId && links[0].playlistId && !links[0].playlistId.startsWith('RD')) {
    try {
      const [firstMeta, pl] = await Promise.all([
        getVideoMeta(links[0].videoId),
        getPlaylistTracks(links[0].playlistId, 30),
      ]);
      const firstItem = { ...firstMeta, startSeconds: links[0].startSeconds || 0 };
      const rest = pl.items.filter((i) => i.id !== firstItem.id);
      if (rest.length > 0) {
        return {
          isPlaylist: true,
          playlistTitle: pl.title,
          items: [firstItem, ...rest],
        };
      }
    } catch {
      // Fall back to resolving the single video
    }
  }

  // One or multiple direct video URLs
  const uniqueLinks = [];
  const seen = new Set();
  for (const l of links) {
    if (l.videoId && !seen.has(l.videoId) && uniqueLinks.length < 25) {
      seen.add(l.videoId);
      uniqueLinks.push(l);
    }
  }

  const resolved = await Promise.all(
    uniqueLinks.map(async (l) => {
      const meta = await getVideoMeta(l.videoId);
      return { ...meta, startSeconds: l.startSeconds || 0 };
    })
  );

  return {
    isPlaylist: resolved.length > 1,
    playlistTitle: resolved.length > 1 ? `${resolved.length} Pasted Links` : '',
    items: resolved,
  };
}

export async function searchYouTube(rawQuery, limit = 18, { filter = 'all' } = {}) {
  const query = String(rawQuery || '').trim();
  if (!query) return [];

  const direct = await resolveYouTubeLinks(query);
  if (direct && direct.items.length > 0) {
    return direct.items;
  }

  let effectiveQuery = query;
  if (filter === 'songs' && !/\b(song|audio|lyrics|music|official)\b/i.test(query)) {
    effectiveQuery = `${query} song`;
  } else if (filter === 'official' && !/\bofficial\b/i.test(query)) {
    effectiveQuery = `${query} official video`;
  }

  const normalizedKey = `q:${effectiveQuery.toLowerCase()}:${filter}:${limit}`;
  const cached = getCached(normalizedKey);
  if (cached) return cached;

  // sp=EgIQAQ%3D%3D restricts YouTube search cleanly to Videos only; fall back to unfiltered if sparse
  const urls = [
    `https://www.youtube.com/results?search_query=${encodeURIComponent(effectiveQuery)}&sp=EgIQAQ%253D%253D&hl=en`,
    `https://www.youtube.com/results?search_query=${encodeURIComponent(effectiveQuery)}&hl=en`,
  ];

  let items = [];
  let lastError = null;

  for (const url of urls) {
    try {
      const res = await fetch(url, {
        headers: YT_HEADERS,
        signal: AbortSignal.timeout(9000),
      });
      if (!res.ok) {
        lastError = new Error(`YouTube search HTTP ${res.status}`);
        continue;
      }

      const html = await res.text();
      const initialData = extractInitialDataJson(html);
      if (!initialData) {
        lastError = new Error('Could not parse YouTube search response');
        continue;
      }

      items = extractPrimarySearchResults(initialData, limit);
      if (items.length < 4) {
        const seen = new Set(items.map((i) => i.id));
        collectFallbackRenderers(initialData, items, seen, limit);
      }

      if (items.length >= 3) break;
    } catch (err) {
      lastError = err;
    }
  }

  if (!items.length && lastError) {
    throw lastError;
  }

  setCached(normalizedKey, items);
  return items;
}

export async function suggestYouTube(rawQuery) {
  const query = String(rawQuery || '').trim();
  if (query.length < 2 || extractVideoId(query)) return [];

  const cacheKey = `sug:${query.toLowerCase()}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const url = `https://suggestqueries.google.com/complete/search?client=firefox&ds=yt&q=${encodeURIComponent(
    query
  )}`;
  const res = await fetch(url, {
    headers: YT_HEADERS,
    signal: AbortSignal.timeout(4000),
  });
  if (!res.ok) return [];
  const data = await res.json();
  const suggestions = Array.isArray(data?.[1])
    ? data[1].filter((s) => typeof s === 'string').slice(0, 7)
    : [];

  setCached(cacheKey, suggestions);
  return suggestions;
}

export async function discoverYouTube(rawCategory = 'trending', limit = 16) {
  const key = DISCOVER_CATEGORIES[rawCategory] ? rawCategory : 'trending';
  const cacheKey = `disc:${key}:${limit}`;
  const cached = getCached(cacheKey, DISCOVER_CACHE_TTL_MS);
  if (cached) return cached;

  const items = await searchYouTube(DISCOVER_CATEGORIES[key].query, limit, { filter: 'all' });
  setCached(cacheKey, items);
  return items;
}

export async function getRelatedVideos(videoId, limit = 10) {
  if (!/^[a-zA-Z0-9_-]{11}$/.test(String(videoId || ''))) return [];
  const cacheKey = `rel:${videoId}:${limit}`;
  const cached = getCached(cacheKey, DISCOVER_CACHE_TTL_MS);
  if (cached) return cached;

  const url = `https://www.youtube.com/watch?v=${videoId}&hl=en`;
  const res = await fetch(url, {
    headers: YT_HEADERS,
    signal: AbortSignal.timeout(9000),
  });
  if (!res.ok) return [];

  const html = await res.text();
  const initialData = extractInitialDataJson(html);
  if (!initialData) return [];

  const secondary =
    initialData?.contents?.twoColumnWatchNextResults?.secondaryResults?.secondaryResults
      ?.results || [];

  const out = [];
  const seen = new Set([videoId]);

  for (const entry of secondary) {
    if (out.length >= limit) break;
    const item =
      normalizeRenderer(entry?.compactVideoRenderer) ||
      normalizeLockup(entry?.lockupViewModel);
    if (item && !seen.has(item.id)) {
      seen.add(item.id);
      out.push(item);
    }
  }

  if (out.length < 4) {
    collectFallbackRenderers(secondary, out, seen, limit);
  }

  setCached(cacheKey, out);
  return out;
}
