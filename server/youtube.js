const SEARCH_CACHE_MAX = 200;
const SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;
const searchCache = new Map();

const YT_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9',
};

function getCached(key) {
  const entry = searchCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at > SEARCH_CACHE_TTL_MS) {
    searchCache.delete(key);
    return null;
  }
  return entry.data;
}

function setCached(key, data) {
  if (searchCache.size >= SEARCH_CACHE_MAX) {
    const oldestKey = searchCache.keys().next().value;
    searchCache.delete(oldestKey);
  }
  searchCache.set(key, { data, at: Date.now() });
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

    // Walk matching braces while respecting JSON string literals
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

function collectVideoRenderers(node, out, seen, limit) {
  if (!node || typeof node !== 'object' || out.length >= limit) return;

  if (Array.isArray(node)) {
    for (const item of node) {
      if (out.length >= limit) break;
      collectVideoRenderers(item, out, seen, limit);
    }
    return;
  }

  if (node.videoRenderer && typeof node.videoRenderer === 'object') {
    const vr = node.videoRenderer;
    const id = typeof vr.videoId === 'string' ? vr.videoId.trim() : '';
    if (/^[a-zA-Z0-9_-]{11}$/.test(id) && !seen.has(id)) {
      const title = extractText(vr.title);
      if (title) {
        seen.add(id);
        const channel =
          extractText(vr.ownerText) ||
          extractText(vr.longBylineText) ||
          extractText(vr.shortBylineText) ||
          'YouTube';
        const durationText = extractText(vr.lengthText);
        const durationSec = parseDurationText(durationText);
        const thumbs = vr.thumbnail?.thumbnails;
        const bestThumb =
          (Array.isArray(thumbs) && thumbs.length > 0 && thumbs[thumbs.length - 1]?.url) ||
          `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;

        out.push({
          id,
          title,
          channel,
          durationSec,
          durationText: durationText || (durationSec > 0 ? formatDuration(durationSec) : 'LIVE'),
          thumbnail: bestThumb.startsWith('//') ? `https:${bestThumb}` : bestThumb,
          views: 0,
        });
      }
    }
    return;
  }

  for (const val of Object.values(node)) {
    if (out.length >= limit) break;
    if (val && typeof val === 'object') {
      collectVideoRenderers(val, out, seen, limit);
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
    thumbnail: data.thumbnail_url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
    views: 0,
  };
}

export async function getVideoMeta(videoId) {
  const cacheKey = `vid:${videoId}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  // Try oEmbed first (fast, official, reliable)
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
      thumbnail: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
      views: 0,
    };
  }
}

export async function searchYouTube(rawQuery, limit = 16) {
  const query = String(rawQuery || '').trim();
  if (!query) return [];

  const directId = extractVideoId(query);
  if (directId) {
    const meta = await getVideoMeta(directId);
    return [meta];
  }

  const normalizedKey = `q:${query.toLowerCase()}:${limit}`;
  const cached = getCached(normalizedKey);
  if (cached) return cached;

  const url = `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=en&gl=US`;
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

  const items = [];
  collectVideoRenderers(initialData, items, new Set(), limit);
  setCached(normalizedKey, items);
  return items;
}
