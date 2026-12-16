// Pure helpers: classifying requests, spotting segments, naming files.

const EXT = /\.(mp4|m4v|webm|mkv|mov|avi|flv|ogv|3gp|mp3|m4a|aac|ogg|oga|opus|wav|flac)$/i;
const AUDIO_EXT = new Set(['mp3', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'wav', 'flac']);
const MIME_EXT = {
  'video/mp4': 'mp4', 'video/x-m4v': 'mp4', 'video/webm': 'webm', 'video/x-matroska': 'mkv',
  'video/quicktime': 'mov', 'video/ogg': 'ogv', 'video/x-flv': 'flv', 'video/3gpp': '3gp', 'video/x-msvideo': 'avi',
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac',
  'audio/ogg': 'ogg', 'audio/webm': 'webm', 'audio/wav': 'wav', 'audio/x-wav': 'wav', 'audio/flac': 'flac',
};

/** Decides whether a response is something we can save. Returns { kind, ext, audio } or null. */
export function classify(url, mime = '') {
  if (!/^https?:/.test(url)) return null;
  const path = new URL(url).pathname;
  mime = mime.split(';')[0].trim().toLowerCase();
  if (/mpegurl/.test(mime) || /\.m3u8$/i.test(path)) return { kind: 'hls' };
  if (mime === 'application/dash+xml' || /\.mpd$/i.test(path)) return { kind: 'dash' };
  if (/\.(ts|m4s|m2ts|cmfv|cmfa|m4f)$/i.test(path) || /^video\/(mp2t|iso\.segment)$/.test(mime)) return null;
  const ext = EXT.exec(path)?.[1].toLowerCase();
  const isMedia = /^(video|audio)\//.test(mime);
  if (!isMedia && !(ext && (mime === '' || mime.endsWith('/octet-stream')))) return null;
  const finalExt = ext ?? MIME_EXT[mime] ?? (mime.startsWith('audio/') ? 'm4a' : 'mp4');
  return { kind: 'direct', ext: finalExt, audio: mime.startsWith('audio/') || (!isMedia && AUDIO_EXT.has(finalExt)) };
}

/** Full file size from response headers (a map with lower-case names). */
export function sizeOf(headers) {
  const total = /\/(\d+)$/.exec(headers['content-range'] ?? '')?.[1];
  return Number(total ?? headers['content-length']) || 0;
}

/** Same pattern for every numbered sibling: /v/720p/seg-12.mp4 and /v/1080p/seg-3.mp4. */
export function urlPattern(url) {
  const u = new URL(url);
  return u.host + u.pathname.replace(/[0-9a-f]{8,}|\d+/gi, '#');
}

const bare = (url) => url.split(/[?#]/)[0];

/** Hides stream pieces and playlists that belong to another entry. Newest first. */
export function visibleItems(items, { minSize = 0 } = {}) {
  const patterns = new Set(items.flatMap((i) => i.patterns ?? []));
  const children = new Set(items.flatMap((i) => i.children ?? []));
  const childPaths = new Set([...children].map(bare).filter((u) => /\.m3u8$/i.test(u)));
  // Scripts fetching many numbered files are feeding a player piece by piece.
  const scripted = {};
  for (const i of items) {
    if (i.kind === 'direct' && i.viaScript) {
      const p = urlPattern(i.url);
      scripted[p] = (scripted[p] ?? 0) + 1;
    }
  }
  return items.filter((i) => {
    if (i.kind !== 'direct') return !children.has(i.url) && !childPaths.has(bare(i.url));
    const p = urlPattern(i.url);
    return !patterns.has(p) && !(i.viaScript && scripted[p] >= 3) && !(i.size && i.size < minSize);
  }).sort((a, b) => b.time - a.time);
}

export function isExcluded(...urls) {
  return urls.some((u) => {
    let host;
    try { host = new URL(u).hostname; } catch { return false; }
    return /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com|googlevideo\.com)$/.test(host);
  });
}

export function safeFilename(title, ext) {
  let name = (title ?? '')
    .replace(/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁦-⁩﻿]/g, '')
    .replace(/[\\/:*?"<>|~]/g, ' ')
    .replace(/\s+/g, ' ');
  name = [...name].slice(0, 120).join('').replace(/^[.\s]+|[.\s]+$/g, '');
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(name)) name = `_${name}`;
  return `${name || 'video'}.${ext}`;
}

export function qualityLabel({ height, width, fps, bandwidth, audioOnly }) {
  const rate = !bandwidth ? '' : bandwidth >= 1e6
    ? `${(bandwidth / 1e6).toFixed(1)} Mbps` : `${Math.round(bandwidth / 1e3)} kbps`;
  const short = height && width ? Math.min(height, width) : height;
  const size = audioOnly ? 'Audio' : short ? `${short}p${fps > 31 ? Math.round(fps) : ''}` : '';
  return [size, rate].filter(Boolean).join(' · ');
}

/**
 * Identifies a video in the download history, as hashes so the history can't be read as a list
 * of visited addresses. The second key survives access tokens that change on every visit.
 */
export async function historyKeys({ url, pageUrl }) {
  const plain = bare(url);
  const texts = [url];
  if (EXT.test(plain) || /\.(m3u8|mpd)$/i.test(plain)) texts.push(`${plain} ${(pageUrl ?? '').split('#')[0]}`);
  return Promise.all(texts.map(async (text) => {
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(hash, 0, 12), (b) => b.toString(16).padStart(2, '0')).join('');
  }));
}
