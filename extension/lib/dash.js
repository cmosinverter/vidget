// MPEG-DASH manifest parser. Produces the same segment shape as hls.js.
import { parseXml, kid, kids } from './xml.js';

export function parseDuration(s) {
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?)?$/.exec(s ?? '');
  return m ? (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0) : 0;
}

const fill = (tpl, vars) => tpl.replace(/\$(?:(\w+?)(?:%0(\d+)d)?)?\$/g, (_, name, pad) =>
  (name ? String(vars[name] ?? '').padStart(Number(pad) || 0, '0') : '$'));

const parseRange = (s) => (s ? s.split('-').map(Number) : null);

export function parseDash(text, manifestUrl, now = Date.now()) {
  const mpd = kid(parseXml(text), 'MPD');
  if (!mpd) throw new Error('Not a DASH manifest');
  const live = mpd.attrs.type === 'dynamic';
  const total = parseDuration(mpd.attrs.mediaPresentationDuration);
  const resolveBase = (node, base) => {
    const b = kid(node, 'BaseURL')?.text.trim();
    return b ? new URL(b, base).href : base;
  };
  const mpdBase = resolveBase(mpd, manifestUrl);

  const periods = kids(mpd, 'Period');
  let cursor = 0;
  const timing = periods.map((p, i) => {
    const start = p.attrs.start ? parseDuration(p.attrs.start) : cursor;
    const next = periods[i + 1]?.attrs.start;
    const duration = parseDuration(p.attrs.duration)
      || (next ? parseDuration(next) - start : 0)
      || (total ? total - start : 0);
    cursor = start + duration;
    return { start, duration };
  });

  const tracks = { video: [], audio: [] };
  let drm = false;

  periods.forEach((period, part) => {
    const periodBase = resolveBase(period, mpdBase);
    const seen = { video: 0, audio: 0 };
    for (const set of kids(period, 'AdaptationSet')) {
      const setBase = resolveBase(set, periodBase);
      if (kid(set, 'ContentProtection')) drm = true;
      for (const rep of kids(set, 'Representation')) {
        const a = { ...set.attrs, ...rep.attrs };
        const kind = /^(video|audio)/.exec(a.contentType ?? a.mimeType ?? '')?.[1];
        // Trick-play sets hold low-rate preview video, not the programme.
        if (!kind || kids(set, 'EssentialProperty').some((e) => /trickmode/.test(e.attrs.schemeIdUri))) continue;
        if (kid(rep, 'ContentProtection')) drm = true;
        const segments = repSegments({
          levels: [period, set, rep], rep: a, base: resolveBase(rep, setBase), part, live,
          period: timing[part], now,
          availabilityStart: Date.parse(mpd.attrs.availabilityStartTime) || 0,
          windowDepth: parseDuration(mpd.attrs.timeShiftBufferDepth) || 60,
        });
        const index = seen[kind]++;
        const list = tracks[kind];
        if (part > 0) {
          // Later periods continue the same representation: match by id, then by position.
          (list.find((t) => t.key === a.id) ?? list[index])?.segments.push(...segments);
          continue;
        }
        const [num, den] = (a.frameRate ?? '').split('/').map(Number);
        list.push({
          key: a.id ?? `${kind}-${index}`,
          width: +a.width || 0,
          height: +a.height || 0,
          fps: num / (den || 1) || 0,
          bandwidth: +a.bandwidth || 0,
          codecs: a.codecs ?? '',
          lang: a.lang ?? '',
          name: kid(set, 'Label')?.text.trim() ?? '',
          segments,
        });
      }
    }
  });

  return {
    ...tracks, drm, live,
    duration: total || cursor,
    targetDuration: parseDuration(mpd.attrs.minimumUpdatePeriod) || 4,
  };
}

function repSegments({ levels, rep, base, part, live, period, now, availabilityStart, windowDepth }) {
  const find = (name) => {
    const nodes = levels.map((l) => kid(l, name)).filter(Boolean);
    if (!nodes.length) return null;
    const inner = (child) => nodes.map((n) => kid(n, child)).filter(Boolean).pop();
    return {
      attrs: Object.assign({}, ...nodes.map((n) => n.attrs)),
      timeline: inner('SegmentTimeline'), init: inner('Initialization'), last: nodes.at(-1),
    };
  };
  const abs = (u) => new URL(u, base).href;
  const vars = { RepresentationID: rep.id, Bandwidth: rep.bandwidth };

  const tpl = find('SegmentTemplate');
  if (tpl?.attrs.media) {
    const timescale = +tpl.attrs.timescale || 1;
    const first = +(tpl.attrs.startNumber ?? 1);
    const offset = +tpl.attrs.presentationTimeOffset || 0;
    const map = tpl.attrs.initialization ? { url: abs(fill(tpl.attrs.initialization, vars)), range: null } : null;
    const make = (number, time, d) => ({
      url: abs(fill(tpl.attrs.media, { ...vars, Number: number, Time: time })),
      range: null, duration: d / timescale, map, key: null, seq: number, part,
    });
    const elapsed = (now - availabilityStart) / 1000 - period.start;
    const out = [];

    if (tpl.timeline) {
      const rows = kids(tpl.timeline, 'S');
      let t = 0, n = first;
      rows.forEach((s, i) => {
        if (s.attrs.t !== undefined) t = +s.attrs.t;
        const d = +s.attrs.d;
        if (!(d > 0)) return;
        let repeat = +(s.attrs.r ?? 0);
        if (repeat < 0) {
          const end = rows[i + 1]?.attrs.t ?? offset + (period.duration || elapsed) * timescale;
          repeat = Math.max(0, Math.ceil((end - t) / d) - 1);
        }
        for (let k = 0; k <= repeat; k++) { out.push(make(n++, t, d)); t += d; }
      });
      return out;
    }

    const d = +tpl.attrs.duration;
    if (!(d > 0)) return out;
    const seconds = d / timescale;
    const end = live ? Math.floor(elapsed / seconds) : Math.ceil(period.duration / seconds - 1e-6);
    const begin = live ? Math.max(0, end - Math.ceil(windowDepth / seconds)) : 0;
    for (let i = begin; i < end; i++) out.push(make(first + i, offset + i * d, d));
    return out;
  }

  const list = find('SegmentList');
  if (list) {
    const d = (+list.attrs.duration || 0) / (+list.attrs.timescale || 1);
    const map = list.init
      ? { url: abs(list.init.attrs.sourceURL ?? ''), range: parseRange(list.init.attrs.range) } : null;
    return kids(list.last, 'SegmentURL').map((s, i) => ({
      url: abs(s.attrs.media ?? ''), range: parseRange(s.attrs.mediaRange), duration: d, map, key: null, seq: i, part,
    }));
  }

  // SegmentBase or plain BaseURL: the representation is one complete file.
  return [{ url: base, range: null, duration: period.duration, map: null, key: null, seq: 0, part }];
}
