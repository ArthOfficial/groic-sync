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

export function extractVideoId(rawInput) {
  if (!rawInput || typeof rawInput !== 'string') return null;
  const input = rawInput.trim();

  if (/^[a-zA-Z0-9_-]{11}$/.test(input)) {
    return input;
  }

  try {
    const normalized = /^https?:\/\//i.test(input) ? input : `https://${input}`;
    const url = new URL(normalized);
    const host = url.hostname.replace(/^www\./i, '').toLowerCase();

    if (host === 'youtu.be') {
      const id = url.pathname.split('/').filter(Boolean)[0];
      return id && /^[a-zA-Z0-9_-]{11}$/.test(id) ? id : null;
    }

    if (
      host === 'youtube.com' ||
      host === 'm.youtube.com' ||
      host === 'music.youtube.com' ||
      host === 'youtube-nocookie.com'
    ) {
      const v = url.searchParams.get('v');
      if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) return v;

      const parts = url.pathname.split('/').filter(Boolean);
      if (['embed', 'shorts', 'live', 'v'].includes(parts[0]) && parts[1]) {
        return /^[a-zA-Z0-9_-]{11}$/.test(parts[1]) ? parts[1] : null;
      }
    }
  } catch {
    return null;
  }

  return null;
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

export async function searchYouTube(rawQuery, limit = 18, { filter = 'all' } = {}) {
  const query = String(rawQuery || '').trim();
  if (!query) return [];

  const directId = extractVideoId(query);
  if (directId) {
    const meta = await getVideoMeta(directId);
    return [meta];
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

  // sp=EgIQAQ%3D%3D restricts YouTube search cleanly to Videos only (no channels/playlists cluttering top slots)
  const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(
    effectiveQuery
  )}&sp=EgIQAQ%253D%253D&hl=en`;

  const res = await fetch(url, {
    headers: YT_HEADERS,
    signal: AbortSignal.timeout(9000),
  });
  if (!res.ok) {
    throw new Error(`YouTube search HTTP ${res.status}`);
  }

  const html = await res.text();
  const initialData = extractInitialDataJson(html);
  if (!initialData) {
    throw new Error('Could not parse YouTube search response');
  }

  let items = extractPrimarySearchResults(initialData, limit);
  if (items.length < 4) {
    const seen = new Set(items.map((i) => i.id));
    collectFallbackRenderers(initialData, items, seen, limit);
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
