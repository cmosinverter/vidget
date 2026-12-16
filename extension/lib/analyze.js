// Reads a manifest and describes the choices it offers.
import { parseHls } from './hls.js';
import { parseDash } from './dash.js';
import { qualityLabel, urlPattern } from './media.js';

const byQuality = (a, b) => (a.audioOnly ? 1 : 0) - (b.audioOnly ? 1 : 0)
  || b.height - a.height || b.bandwidth - a.bandwidth;

const patternsOf = (segments) => [...new Set(segments.slice(0, 50)
  .flatMap((s) => [s.url, s.map?.url]).filter(Boolean).map(urlPattern))];

/** getText(url) resolves to { text, finalUrl }. */
export async function analyze(kind, url, getText) {
  const { text, finalUrl } = await getText(url);
  return kind === 'hls' ? analyzeHls(text, finalUrl, url, getText) : analyzeDash(text, finalUrl);
}

async function analyzeHls(text, base, url, getText) {
  const list = parseHls(text, base);
  if (list.type === 'media') {
    if (!list.segments.length && !list.live) throw new Error('Empty playlist');
    return {
      variants: [{ key: url, url, label: '', bandwidth: 0, height: 0 }], audios: [], children: [],
      duration: list.duration, live: list.live, drm: list.drm, patterns: patternsOf(list.segments),
    };
  }
  const seen = new Set();
  const variants = list.variants.slice().sort(byQuality).map((v) => ({
    key: v.url, url: v.url, label: qualityLabel(v), height: v.height, bandwidth: v.bandwidth,
    audioGroup: v.audioGroup, audioOnly: v.audioOnly,
  })).filter((v) => {
    const id = `${v.label}|${v.audioGroup}`; // drops backup-CDN copies
    return !seen.has(id) && seen.add(id);
  });
  if (!variants.length) throw new Error('Empty playlist');
  // Duration, live status and protection are only stated in the media playlist.
  const first = await getText(variants[0].url);
  const media = parseHls(first.text, first.finalUrl);
  return {
    variants,
    audios: list.audios.map((a, i) => ({
      key: a.url, url: a.url, label: a.name || a.lang || `#${i + 1}`, group: a.group, isDefault: a.isDefault,
    })),
    children: [...list.variants, ...list.audios].map((v) => v.url),
    duration: media.duration, live: media.live,
    drm: list.drm || media.drm, patterns: patternsOf(media.segments ?? []),
  };
}

function analyzeDash(text, base) {
  const m = parseDash(text, base);
  if (!m.video.length && !m.audio.length) throw new Error('Empty manifest');
  const describe = (t, audioOnly) => ({
    key: t.key, label: qualityLabel({ ...t, audioOnly }), height: t.height, bandwidth: t.bandwidth, audioOnly,
  });
  const audios = m.audio.slice().sort((a, b) => b.bandwidth - a.bandwidth);
  return {
    variants: m.video.length
      ? m.video.map((t) => describe(t, false)).sort(byQuality)
      : audios.map((t) => describe(t, true)),
    audios: !m.video.length ? [] : audios.map((t) => ({
      key: t.key, isDefault: t === m.audio[0],
      label: [t.name || t.lang, qualityLabel({ bandwidth: t.bandwidth })].filter(Boolean).join(' · '),
    })),
    duration: m.duration, live: m.live, drm: m.drm, children: [],
    patterns: patternsOf([...m.video, ...m.audio].flatMap((t) => t.segments.slice(0, 3))),
  };
}
