// HLS playlist parser.
// Segment shape shared with dash.js:
// { url, range: [start, endInclusive] | null, duration, map: { url, range } | null,
//   key: { url, iv: Uint8Array } | null, seq, part }   part changes where timestamps may reset.

const attrs = (s) => {
  const out = {};
  for (const m of s.matchAll(/([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g)) out[m[1]] = m[3] ?? m[2];
  return out;
};

const hexToBytes = (hex) => {
  const h = hex.replace(/^0x/i, '').padStart(32, '0');
  return Uint8Array.from(h.match(/../g), (b) => parseInt(b, 16));
};

const seqToIv = (seq) => {
  const iv = new Uint8Array(16);
  new DataView(iv.buffer).setBigUint64(8, BigInt(seq));
  return iv;
};

const VIDEO_CODEC = /avc|hvc|hev|vp0?[89]|av01|dvh|mp4v/i;

const isProtected = (a) =>
  a.METHOD !== 'NONE' && (a.METHOD !== 'AES-128' || (a.KEYFORMAT ?? 'identity') !== 'identity');

export function parseHls(text, baseUrl) {
  if (!text.trimStart().startsWith('#EXTM3U')) throw new Error('Not an HLS playlist');
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const abs = (u) => new URL(u, baseUrl).href;
  return lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'))
    ? parseMaster(lines, abs)
    : parseMedia(lines, abs);
}

function parseMaster(lines, abs) {
  const variants = [];
  const audios = [];
  let drm = false;
  let pending = null;
  for (const line of lines) {
    if (line.startsWith('#EXT-X-STREAM-INF:')) pending = attrs(line.slice(18));
    else if (line.startsWith('#EXT-X-MEDIA:')) {
      const a = attrs(line.slice(13));
      if (a.TYPE === 'AUDIO' && a.URI) {
        audios.push({
          url: abs(a.URI), group: a['GROUP-ID'], name: a.NAME ?? '', lang: a.LANGUAGE ?? '',
          isDefault: a.DEFAULT === 'YES',
        });
      }
    } else if (line.startsWith('#EXT-X-SESSION-KEY:')) drm ||= isProtected(attrs(line.slice(19)));
    else if (!line.startsWith('#') && pending) {
      const [width, height] = (pending.RESOLUTION ?? '').split('x').map(Number);
      const codecs = pending.CODECS ?? '';
      variants.push({
        url: abs(line),
        width: width || 0,
        height: height || 0,
        bandwidth: Number(pending['AVERAGE-BANDWIDTH'] ?? pending.BANDWIDTH) || 0,
        fps: Number(pending['FRAME-RATE']) || 0,
        codecs,
        audioGroup: pending.AUDIO ?? null,
        audioOnly: !height && !!codecs && !VIDEO_CODEC.test(codecs),
      });
      pending = null;
    }
  }
  return { type: 'master', variants, audios, drm };
}

function parseMedia(lines, abs) {
  const segments = [];
  let seq = 0, part = 0, duration = 0, range = null, rangeEnd = 0, map = null, key = null;
  let gap = false, ended = false, drm = false, targetDuration = 0;

  const byteRange = (s, prevEnd) => {
    const [len, off] = s.split('@').map(Number);
    const start = off ?? prevEnd;
    return [start, start + len - 1];
  };

  for (const line of lines) {
    const colon = line.indexOf(':');
    const tag = !line.startsWith('#') ? '' : colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? '' : line.slice(colon + 1);
    switch (tag) {
      case '#EXT-X-MEDIA-SEQUENCE': seq = Number(value) || 0; break;
      case '#EXT-X-DISCONTINUITY-SEQUENCE': part = Number(value) || 0; break;
      case '#EXT-X-TARGETDURATION': targetDuration = Number(value) || 0; break;
      case '#EXT-X-DISCONTINUITY': part++; break;
      case '#EXT-X-GAP': gap = true; break;
      case '#EXT-X-ENDLIST': ended = true; break;
      case '#EXT-X-PLAYLIST-TYPE': if (value === 'VOD') ended = true; break;
      case '#EXTINF': duration = parseFloat(value) || 0; break;
      case '#EXT-X-BYTERANGE': range = byteRange(value, rangeEnd); break;
      case '#EXT-X-MAP': {
        const a = attrs(value);
        map = { url: abs(a.URI), range: a.BYTERANGE ? byteRange(a.BYTERANGE, 0) : null };
        break;
      }
      case '#EXT-X-KEY': {
        const a = attrs(value);
        if (a.METHOD === 'NONE') key = null;
        else if (isProtected(a)) drm = true;
        else key = { url: abs(a.URI), iv: a.IV ? hexToBytes(a.IV) : null };
        break;
      }
      case '':
        if (!gap) {
          segments.push({
            url: abs(line), range, duration, map, seq, part,
            key: key && { url: key.url, iv: key.iv ?? seqToIv(seq) },
          });
        }
        rangeEnd = range ? range[1] + 1 : 0;
        seq++;
        range = null;
        gap = false;
        break;
    }
  }
  return {
    type: 'media', segments, drm, targetDuration,
    live: !ended,
    duration: segments.reduce((t, s) => t + s.duration, 0),
  };
}
