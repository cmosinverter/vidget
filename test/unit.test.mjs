import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHls } from '../extension/lib/hls.js';
import { parseDash, parseDuration } from '../extension/lib/dash.js';
import { classify, sizeOf, visibleItems, safeFilename, isExcluded, qualityLabel } from '../extension/lib/media.js';
import { analyze } from '../extension/lib/analyze.js';

const B = 'https://cdn.test/v/master.m3u8';

test('hls master: variants, quoted commas, audio groups', () => {
  const r = parseHls(`#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English, main",DEFAULT=YES,URI="a/en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2",AUDIO="a"
720/p.m3u8?t=1
#EXT-X-STREAM-INF:BANDWIDTH=64000,CODECS="mp4a.40.2"
/aud.m3u8`, B);
  assert.equal(r.variants[0].url, 'https://cdn.test/v/720/p.m3u8?t=1');
  assert.equal(r.variants[0].height, 720);
  assert.equal(r.variants[0].audioGroup, 'a');
  assert.equal(r.variants[1].audioOnly, true);
  assert.equal(r.audios[0].name, 'English, main');
});

test('hls media: keys, iv from sequence, ranges, maps, discontinuity', () => {
  const r = parseHls(`#EXTM3U
#EXT-X-TARGETDURATION:4
#EXT-X-MEDIA-SEQUENCE:258
#EXT-X-MAP:URI="i.mp4",BYTERANGE="100@0"
#EXT-X-KEY:METHOD=AES-128,URI="k"
#EXTINF:4.0,
#EXT-X-BYTERANGE:50@100
f.mp4
#EXTINF:3.5,title
#EXT-X-BYTERANGE:60
f.mp4
#EXT-X-DISCONTINUITY
#EXT-X-KEY:METHOD=NONE
#EXTINF:1,
https://other.test/g.mp4
#EXT-X-ENDLIST`, B);
  const [a, b, c] = r.segments;
  assert.deepEqual(a.map.range, [0, 99]);
  assert.deepEqual(a.range, [100, 149]);
  assert.deepEqual(b.range, [150, 209]);
  assert.deepEqual([...a.key.iv.slice(14)], [1, 2]);
  assert.equal(c.url, 'https://other.test/g.mp4');
  assert.equal(c.key, null);
  assert.equal(c.part, 1);
  assert.equal(r.live, false);
  assert.equal(r.duration, 8.5);
});

test('hls: protected streams flagged, no ENDLIST means live', () => {
  const r = parseHls('#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x"\n#EXTINF:1,\na.ts', B);
  assert.equal(r.drm, true);
  assert.equal(r.live, true);
  assert.throws(() => parseHls('<html>', B));
});

const mpd = (body, attrs = 'mediaPresentationDuration="PT10S"') => `<?xml version="1.0"?><!-- c --><MPD ${attrs}>${body}</MPD>`;

test('dash: numbered template with inheritance and padding', () => {
  const r = parseDash(mpd(`<Period><AdaptationSet contentType="video">
    <SegmentTemplate timescale="1000" duration="4000" startNumber="0" initialization="$RepresentationID$/i.mp4" media="$RepresentationID$/$Number%03d$.m4s?a=1&amp;b=2"/>
    <Representation id="v1" width="640" height="360" bandwidth="5"/></AdaptationSet></Period>`), 'https://x.test/d/m.mpd');
  const s = r.video[0].segments;
  assert.equal(s.length, 3);
  assert.equal(s[2].url, 'https://x.test/d/v1/002.m4s?a=1&b=2');
  assert.equal(s[0].map.url, 'https://x.test/d/v1/i.mp4');
});

test('dash: timeline repeats, multi-period, BaseURL-only, protection', () => {
  const period = (id) => `<Period duration="PT5S"><BaseURL>${id}/</BaseURL><AdaptationSet mimeType="audio/mp4">
    <SegmentTemplate timescale="1" media="$Time$.m4s"><SegmentTimeline><S t="0" d="2" r="1"/><S d="1"/></SegmentTimeline></SegmentTemplate>
    <Representation id="a" bandwidth="1"/></AdaptationSet></Period>`;
  const r = parseDash(mpd(period('p0') + period('p1')), 'https://x.test/m.mpd');
  assert.deepEqual(r.audio[0].segments.map((s) => `${s.part}:${new URL(s.url).pathname}`),
    ['0:/p0/0.m4s', '0:/p0/2.m4s', '0:/p0/4.m4s', '1:/p1/0.m4s', '1:/p1/2.m4s', '1:/p1/4.m4s']);
  const single = parseDash(mpd(`<Period><AdaptationSet mimeType="video/mp4"><ContentProtection/>
    <Representation id="1"><BaseURL>full.mp4</BaseURL><SegmentBase indexRange="0-9"/></Representation></AdaptationSet></Period>`), 'https://x.test/m.mpd');
  assert.equal(single.video[0].segments[0].url, 'https://x.test/full.mp4');
  assert.equal(single.drm, true);
});

test('dash live: segment numbers follow the clock', () => {
  const r = parseDash(mpd(`<Period start="PT0S"><AdaptationSet mimeType="video/mp4"><SegmentTemplate duration="2" startNumber="1" media="$Number$.m4s"/>
    <Representation id="1"/></AdaptationSet></Period>`, 'type="dynamic" availabilityStartTime="1970-01-01T00:00:00Z" timeShiftBufferDepth="PT6S"'),
  'https://x.test/m.mpd', 100_000);
  assert.deepEqual(r.video[0].segments.map((s) => s.seq), [48, 49, 50]);
  assert.equal(parseDuration('P1DT1H2M3.5S'), 90123.5);
});

test('classify and size', () => {
  assert.equal(classify('https://a/x', 'application/vnd.apple.mpegurl').kind, 'hls');
  assert.equal(classify('https://a/x.mpd?z', '').kind, 'dash');
  assert.equal(classify('https://a/seg.ts', 'video/mp2t'), null);
  assert.equal(classify('https://a/x.mp4', 'text/html'), null);
  assert.equal(classify('blob:https://a/x', 'video/mp4'), null);
  assert.deepEqual(classify('https://a/x', 'video/webm; codecs=vp9'), { kind: 'direct', ext: 'webm', audio: false });
  assert.equal(sizeOf({ 'content-range': 'bytes 0-1/5000', 'content-length': '2' }), 5000);
});

test('visibleItems hides segments and child playlists', () => {
  const items = [
    { kind: 'hls', url: 'https://a/m.m3u8', time: 1, children: ['https://a/720.m3u8?t=1'], patterns: ['a/s#.mp#'] },
    { kind: 'hls', url: 'https://a/720.m3u8?t=2', time: 2 },
    { kind: 'direct', url: 'https://a/s12.mp4', time: 3, size: 9e6 },
    { kind: 'direct', url: 'https://a/film.mp4', time: 4, size: 9e6 },
    { kind: 'direct', url: 'https://a/tiny.mp4', time: 5, size: 10 },
    ...[1, 2, 3].map((n) => ({ kind: 'direct', url: `https://b/chunk${n}.mp4`, time: 6, size: 9e6, viaScript: true })),
  ];
  assert.deepEqual(visibleItems(items, { minSize: 1000 }).map((i) => i.url), ['https://a/film.mp4', 'https://a/m.m3u8']);
});

test('names, labels, exclusions', () => {
  assert.equal(safeFilename('../a: "b"?‮', 'mp4'), 'a b.mp4');
  assert.equal(safeFilename('  ', 'mp4'), 'video.mp4');
  assert.equal(safeFilename('con', 'mp4'), '_con.mp4');
  assert.equal(qualityLabel({ height: 1920, width: 1080, fps: 60, bandwidth: 4.2e6 }), '1080p60 · 4.2 Mbps');
  assert.ok(isExcluded('https://www.youtube.com/watch'));
  assert.ok(!isExcluded('https://notyoutube.com/', undefined));
});

test('analyze master reads details from its best variant', async () => {
  const files = {
    [B]: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=2x360\nlo.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2,RESOLUTION=9999x720\nhi.m3u8',
    'https://cdn.test/v/hi.m3u8': '#EXTM3U\n#EXTINF:5,\n1.ts\n#EXT-X-ENDLIST',
  };
  const r = await analyze('hls', B, async (u) => ({ text: files[u], finalUrl: u }));
  assert.equal(r.variants[0].height, 720);
  assert.equal(r.duration, 5);
  assert.equal(r.live, false);
  assert.equal(r.children.length, 2);
});
