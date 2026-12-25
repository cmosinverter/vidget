// Loads the real extension in Chrome, plays generated media from a local server, downloads it
// through the popup and checks the saved files with ffprobe. Needs ffmpeg on PATH.
import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';

const here = path.dirname(fileURLToPath(import.meta.url));
const fx = path.join(here, 'fixtures');
const ff = (...args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { cwd: fx });
const source = (s, size = '640x360', hz = 440) => [
  '-f', 'lavfi', '-i', `testsrc2=s=${size}:r=25:d=${s}`, '-f', 'lavfi', '-i', `sine=frequency=${hz}:duration=${s}`];
const H264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '50', '-c:a', 'aac'];

function makeFixtures() {
  if (existsSync(path.join(fx, 'ready'))) return;
  rmSync(fx, { recursive: true, force: true });
  for (const d of ['ts', 'enc', 'split', 'dash', 'disc', 'live', 'drm']) mkdirSync(path.join(fx, d), { recursive: true });
  ff(...source(6), ...H264, 'film.mp4');
  ff(...source(6), '-c:v', 'libvpx', '-b:v', '1M', '-c:a', 'libvorbis', 'film.webm');
  const hls = ['-f', 'hls', '-hls_time', '2', '-hls_playlist_type', 'vod'];
  ff('-i', 'film.mp4', '-c', 'copy', ...hls, '-hls_segment_filename', 'ts/s%d.ts', 'ts/hi.m3u8');
  ff(...source(6, '320x180'), ...H264, ...hls, '-hls_segment_filename', 'ts/lo%d.ts', 'ts/lo.m3u8');
  writeFileSync(path.join(fx, 'ts/master.m3u8'), '#EXTM3U\n'
    + '#EXT-X-STREAM-INF:BANDWIDTH=300000,RESOLUTION=320x180\nlo.m3u8\n'
    + '#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360\nhi.m3u8\n');
  writeFileSync(path.join(fx, 'enc/key.bin'), Buffer.from('00112233445566778899aabbccddeeff', 'hex'));
  writeFileSync(path.join(fx, 'enc/info'), 'key.bin\nenc/key.bin\n');
  ff('-i', 'film.mp4', '-c', 'copy', ...hls, '-hls_key_info_file', 'enc/info', '-hls_segment_filename', 'enc/s%d.ts', 'enc/index.m3u8');
  // Separate fMP4 video and audio
  const fmp4 = [...hls, '-hls_segment_type', 'fmp4'];
  ff('-i', 'film.mp4', '-map', '0:v', '-c', 'copy', ...fmp4, '-hls_fmp4_init_filename', 'vinit.mp4', '-hls_segment_filename', 'split/v%d.m4s', 'split/v.m3u8');
  ff('-i', 'film.mp4', '-map', '0:a', '-c', 'copy', ...fmp4, '-hls_fmp4_init_filename', 'ainit.mp4', '-hls_segment_filename', 'split/a%d.m4s', 'split/a.m3u8');
  writeFileSync(path.join(fx, 'split/master.m3u8'), '#EXTM3U\n'
    + '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English",DEFAULT=YES,URI="a.m3u8"\n'
    + '#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360,AUDIO="a"\nv.m3u8\n');
  ff('-i', 'film.mp4', '-c', 'copy', '-f', 'dash', '-seg_duration', '2', 'dash/manifest.mpd');
  // main, main with restarted timestamps, differently sized clip
  const ts = [...H264, '-f', 'mpegts'];
  ff(...source(3), ...ts, 'disc/a.ts');
  ff(...source(3, '640x360', 880), ...ts, 'disc/b.ts');
  ff(...source(1, '320x180'), ...ts, 'disc/ad.ts');
  writeFileSync(path.join(fx, 'disc/index.m3u8'), '#EXTM3U\n#EXT-X-TARGETDURATION:3\n#EXTINF:3,\na.ts\n#EXT-X-DISCONTINUITY\n'
    + '#EXTINF:1,\nad.ts\n#EXT-X-DISCONTINUITY\n#EXTINF:3,\nb.ts\n#EXT-X-ENDLIST\n');
  writeFileSync(path.join(fx, 'drm/index.m3u8'), '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://k",KEYFORMAT="com.apple.streamingkeydelivery"\n#EXTINF:2,\ns0.ts\n#EXT-X-ENDLIST\n');
  writeFileSync(path.join(fx, 'ready'), '');
}

const TYPES = { '.m3u8': 'application/vnd.apple.mpegurl', '.mpd': 'application/dash+xml', '.ts': 'video/mp2t', '.mp4': 'video/mp4', '.webm': 'video/webm', '.m4s': 'video/iso.segment' };
let server, origin, browser, worker, downloads, extId, live;
const refused = [];

/** /page?get=a,b loads media by script; ?video=x uses a <video>. /guarded/* insists on our Referer. */
function serve(req, res) {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/page') {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    const get = (url.searchParams.get('get') ?? '').split(',').filter(Boolean);
    const video = url.searchParams.get('video');
    return res.end(`<title>${url.searchParams.get('title') ?? 'Test clip'}</title>${video ? `<video src="${video}" muted autoplay></video>` : ''}
      <script>for (const u of ${JSON.stringify(get)}) fetch(u)</script>`);
  }
  let file = url.pathname.slice(1);
  if (file.startsWith('guarded/')) {
    if (!req.headers.referer?.startsWith(`${origin}/`)) {
      refused.push(file);
      res.statusCode = 403;
      return res.end('no');
    }
    file = file.slice(8);
  }
  const full = path.join(fx, file);
  if (!full.startsWith(fx) || !existsSync(full) || statSync(full).isDirectory()) { res.statusCode = 404; return res.end(); }
  const body = readFileSync(full);
  res.setHeader('content-type', TYPES[path.extname(full)] ?? 'application/octet-stream');
  res.setHeader('cache-control', 'no-store');
  res.setHeader('accept-ranges', 'bytes');
  const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '');
  if (range) {
    const end = range[2] ? Math.min(+range[2], body.length - 1) : body.length - 1;
    res.statusCode = 206;
    res.setHeader('content-range', `bytes ${range[1]}-${end}/${body.length}`);
    return res.end(body.subarray(+range[1], end + 1));
  }
  res.setHeader('content-length', body.length);
  return res.end(body);
}

before(async () => {
  makeFixtures();
  server = createServer(serve);
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  origin = `http://127.0.0.1:${server.address().port}`;
  downloads = await mkdtemp(path.join(tmpdir(), 'vidget-'));
  browser = await puppeteer.launch({
    headless: !process.env.HEADED, pipe: true,
    enableExtensions: [path.join(here, '../extension')], args: ['--lang=en-US'],
  });
  const target = await browser.waitForTarget((t) => t.type() === 'service_worker' && t.url().endsWith('background.js'));
  worker = await target.worker();
  extId = new URL(target.url()).host;
  const cdp = await browser.target().createCDPSession();
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: downloads });
  await worker.evaluate(() => chrome.storage.local.set({ settings: { minSizeKb: 1 } }));
}, { timeout: 180_000 });

after(async () => {
  live?.kill();
  await browser?.close();
  server?.close();
  if (downloads) rmSync(downloads, { recursive: true, force: true });
});

const wait = async (what, fn, ms = 45_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => { setTimeout(r, 150); });
  }
};

/** Opens a page, then the popup for it. */
async function open(query) {
  const page = await browser.newPage();
  await page.goto(`${origin}/page?${query}`);
  const tabId = await wait('tab', () => worker.evaluate(async (u) => (await chrome.tabs.query({})).find((t) => t.url === u)?.id, page.url()));
  const popup = await browser.newPage();
  popup.on('pageerror', (e) => console.error('popup error:', e.message));
  popup.on('console', (m) => { if (m.type() === 'error') console.error('popup console:', m.text()); });
  await popup.setViewport({ width: 400, height: 600 });
  await popup.goto(`chrome-extension://${extId}/popup/popup.html?tab=${tabId}`);
  await popup.waitForSelector('body[data-ready]');
  return { page, popup, tabId, close: async () => { await popup.close(); await page.close(); } };
}

const job = () => worker.evaluate(async () => (await chrome.storage.session.get('jobs')).jobs?.[0]);

async function finish(since) {
  const j = await wait('download', async () => {
    const x = await job();
    return x && x.id !== since && ['done', 'error', 'canceled'].includes(x.status) && x;
  }, process.env.REMOTE ? 200_000 : 45_000);
  assert.equal(j.status, 'done', `job ended as ${j.status}: ${j.error}`);
  const [d] = await worker.evaluate((id) => chrome.downloads.search({ id }), j.downloadId);
  const file = await wait('file', () => [d.filename, ...readdirSync(downloads).map((f) => path.join(downloads, f))]
    .find((f) => existsSync(f) && statSync(f).size === d.fileSize));
  const info = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]));
  // A full decode catches broken joins that the headers alone would hide.
  const errors = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-'], { stdio: ['ignore', 'pipe', 'pipe'] }).toString();
  const codecs = info.streams.map((s) => s.codec_name).sort().join('+');
  const height = info.streams.find((s) => s.codec_type === 'video')?.height;
  const result = { job: j, codecs, height, duration: +info.format.duration, errors, name: path.basename(d.filename), info };
  rmSync(file, { force: true });
  return result;
}

async function save(query, { format, quality } = {}) {
  const ui = await open(query);
  const before_ = (await job())?.id;
  await ui.popup.waitForSelector('.item .go');
  if (quality) await ui.popup.select('select[name=quality]', await ui.popup.$eval('select[name=quality]', (s, q) => [...s.options].find((o) => o.text.startsWith(q)).value, quality));
  if (format) await ui.popup.select('.choices select[name=format]', format);
  await ui.popup.click('.item .go');
  const r = await finish(before_);
  await ui.close();
  return r;
}

const near = (a, b, tolerance = 0.35) => assert.ok(Math.abs(a - b) <= tolerance, `${a} is not close to ${b}`);

test('direct file, original', async () => {
  const r = await save('video=/film.mp4&title=My%20film');
  assert.equal(r.codecs, 'aac+h264');
  near(r.duration, 6);
});

test('direct file behind a Referer check falls back to our own fetch', async () => {
  const r = await save('video=/guarded/film.mp4');
  assert.equal(r.codecs, 'aac+h264');
  assert.ok(refused.length, 'the plain download should have been refused first');
});

test('asking where to save keeps the title without passing a filename', async () => {
  const set = (askWhere) => worker.evaluate((v) => chrome.storage.local.set({ settings: { minSizeKb: 1, askWhere: v } }), askWhere);
  await set(true);
  try {
    for (const query of ['video=/film.mp4', 'get=/ts/hi.m3u8']) {
      const r = await save(`${query}&title=${encodeURIComponent('影片 100% #1')}`);
      assert.equal(r.codecs, 'aac+h264');
      near(r.duration, 6);
      assert.match(r.name, /^影片 100% #1.*\.mp4$/);
    }
  } finally {
    await set(false);
  }
});

test('a chosen folder is written to directly, without a download', async () => {
  // The picker needs a person, so a folder in the extension's private storage stands in for it.
  const ui = await open('video=/film.mp4&title=Folder%20film');
  const choose = (on) => ui.popup.evaluate(async (yes) => {
    const { setFolder, clearFolder } = await import('../lib/folder.js');
    const root = await navigator.storage.getDirectory();
    if (yes) await setFolder(await root.getDirectoryHandle('picked', { create: true }));
    else { await clearFolder(); await root.removeEntry('picked', { recursive: true }).catch(() => {}); }
    await chrome.storage.local.set({ settings: { minSizeKb: 1, folder: yes ? 'picked' : null } });
  }, on);
  await choose(true);
  try {
    assert.equal(await ui.popup.$eval('#folder-name', (e) => e.textContent), 'picked');
    for (const [n, query] of ['video=/film.mp4', 'get=/ts/hi.m3u8', 'video=/film.mp4'].entries()) {
      const page = await open(`${query}&title=Folder%20film`);
      const since = (await job())?.id;
      await page.popup.waitForSelector('.item .go');
      await page.popup.click('.item .go');
      const j = await wait('saved', async () => {
        const x = await job();
        return x && x.id !== since && ['done', 'error', 'canceled'].includes(x.status) && x;
      });
      assert.equal(j.status, 'done', `job ended as ${j.status}: ${j.error}`);
      assert.equal(j.downloadId ?? null, null, 'should not go through Chrome downloads');
      assert.equal(j.savedAs, n ? `Folder film (${n}).mp4` : 'Folder film.mp4');
      await page.close();
    }
    const files = await ui.popup.evaluate(async () => {
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('picked');
      const out = {};
      for await (const [name, h] of dir.entries()) {
        const f = await h.getFile();
        out[name] = { size: f.size, box: new TextDecoder().decode(await f.slice(4, 8).arrayBuffer()) };
      }
      return out;
    });
    assert.deepEqual(Object.keys(files).sort(), ['Folder film (1).mp4', 'Folder film (2).mp4', 'Folder film.mp4']);
    for (const f of Object.values(files)) { assert.ok(f.size > 10_000); assert.equal(f.box, 'ftyp'); }
  } finally {
    await choose(false);
    await ui.close();
  }
});

test('direct file to MP3', async () => {
  const r = await save('video=/film.mp4', { format: 'mp3' });
  assert.equal(r.codecs, 'mp3');
  near(r.duration, 6);
});

test('VP8 WebM to MP4 re-encodes', async () => {
  const r = await save('video=/film.webm', { format: 'mp4' });
  assert.ok(r.codecs.includes('h264'), r.codecs);
  near(r.duration, 6);
});

test('HLS master: one entry, best quality by default', async () => {
  const ui = await open('get=/ts/master.m3u8,/ts/hi.m3u8,/ts/s0.ts');
  await ui.popup.waitForSelector('.item .go');
  assert.equal((await ui.popup.$$('.item')).length, 1);
  await ui.close();
  const r = await save('get=/ts/master.m3u8');
  assert.equal(r.codecs, 'aac+h264');
  assert.equal(r.height, 360);
  near(r.duration, 6);
});

test('HLS lower quality, MKV', async () => {
  const r = await save('get=/ts/master.m3u8', { quality: '180p', format: 'mkv' });
  assert.equal(r.height, 180);
  assert.match(r.info.format.format_name, /matroska/);
});

test('HLS to WebM re-encodes', async () => {
  const r = await save('get=/ts/hi.m3u8', { format: 'webm' });
  assert.match(r.codecs, /opus\+(vp9|vp8|av1)|av1\+opus/);
  near(r.duration, 6);
});

test('HLS AES-128 behind a Referer check', async () => {
  const r = await save('get=/guarded/enc/index.m3u8');
  assert.equal(r.codecs, 'aac+h264');
  near(r.duration, 6);
});

test('HLS separate audio and video stay in sync', async () => {
  const r = await save('get=/split/master.m3u8');
  assert.equal(r.codecs, 'aac+h264');
  near(r.duration, 6);
  const [a, b] = r.info.streams.map((s) => +s.start_time);
  near(a, b, 0.1);
});

test('HLS with restarted timestamps: joined, odd-sized clip left out', async () => {
  const r = await save('get=/disc/index.m3u8');
  near(r.duration, 6);
  assert.equal(r.height, 360);
  assert.equal(r.job.note, 'skipped');
});

test('DASH', async () => {
  const r = await save('get=/dash/manifest.mpd');
  assert.equal(r.codecs, 'aac+h264');
  near(r.duration, 6);
});

test('DRM stream is shown but not offered', async () => {
  const ui = await open('get=/drm/index.m3u8');
  await ui.popup.waitForFunction(() => /DRM/.test(document.querySelector('.item')?.textContent));
  assert.equal(await ui.popup.$('.item .go'), null);
  await ui.close();
});

test('live stream: record, stop, keep the result', async () => {
  rmSync(path.join(fx, 'live'), { recursive: true, force: true }); // segments from an earlier run would mix in
  mkdirSync(path.join(fx, 'live'));
  live = spawn('ffmpeg', ['-v', 'error', '-y', '-re', ...source(120), ...H264, '-g', '25', '-f', 'hls', '-hls_time', '1',
    '-hls_list_size', '5', 'live/index.m3u8'], { cwd: fx, stdio: 'ignore' });
  await wait('live stream', () => existsSync(path.join(fx, 'live/index.m3u8')));
  const ui = await open('get=/live/index.m3u8');
  const previous = (await job())?.id;
  await ui.popup.waitForSelector('.item .go');
  assert.equal(await ui.popup.$eval('.item .go', (b) => b.textContent), 'Record');
  await ui.popup.click('.item .go');
  await wait('5 s recorded', async () => { const j = await job(); return j?.id !== previous && j.recorded >= 5; });
  await ui.popup.evaluate(() => [...document.querySelectorAll('li button')].find((b) => b.textContent === 'Stop and save').click());
  const r = await finish(previous);
  live.kill();
  assert.equal(r.codecs, 'aac+h264');
  assert.ok(r.duration >= 4.5, `only ${r.duration}s`);
  await ui.close();
});

test('cancel stops the job and frees the worker page', async () => {
  const ui = await open('video=/film.webm');
  await ui.popup.waitForSelector('.item .go');
  await ui.popup.select('.choices select[name=format]', 'mp4');
  await ui.popup.click('.item .go');
  await ui.popup.waitForFunction(() => document.querySelector('#job-list li')?.dataset.status !== 'done');
  await ui.popup.evaluate(() => [...document.querySelectorAll('li button')].find((b) => b.textContent === 'Cancel')?.click());
  await wait('cancel', async () => (await job()).status === 'canceled');
  await new Promise((r) => { setTimeout(r, 1500); });
  assert.equal((await job()).status, 'canceled', 'must stay canceled');
  await wait('worker page closed', () => worker.evaluate(async () => !(await chrome.offscreen.hasDocument())));
  await ui.close();
});

test('page without video shows the hint', async () => {
  const ui = await open('');
  assert.match(await ui.popup.$eval('.empty', (n) => n.textContent), /No videos found yet/);
  await ui.close();
});

test('several at once: select new ones, queue, then shown as downloaded', async () => {
  const query = 'get=/ts/hi.m3u8,/ts/lo.m3u8,/enc/index.m3u8,/split/master.m3u8,/dash/manifest.mpd&title=Batch';
  const ui = await open(query);
  await ui.popup.evaluate(() => document.querySelector('#clear').click());
  await ui.popup.evaluate(() => document.querySelector('#forget').click()); // marks left by earlier tests
  await ui.popup.waitForFunction(() => document.querySelectorAll('.item .go[data-state=new]').length === 5);
  // One on its own first: it must not be picked again by "select all not downloaded".
  await ui.popup.click('.item:last-child .go');
  const states = () => ui.popup.$$eval('.item .go', (b) => b.map((x) => x.dataset.state).join());
  await wait('first marked', async () => await states() === 'new,new,new,new,done');
  await ui.popup.click('#pick-all');
  assert.match(await ui.popup.$eval('#go-all', (b) => b.textContent), /4/);
  mkdirSync(path.join(here, '../dist'), { recursive: true });
  await ui.popup.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
  await ui.popup.screenshot({ path: path.join(here, '../dist/batch.png') });
  await ui.popup.click('#go-all');
  let most = 0;
  await wait('all marked', async () => {
    const all = await worker.evaluate(async () => (await chrome.storage.session.get('jobs')).jobs);
    most = Math.max(most, all.filter((j) => !['queued', 'done'].includes(j.status)).length);
    return await states() === 'done,done,done,done,done';
  }).catch(async (e) => {
    const jobs = await worker.evaluate(async () => (await chrome.storage.session.get('jobs')).jobs);
    throw new Error(`${e.message}: ${await states()} ${JSON.stringify(jobs.map((j) => [j.status, j.error, j.source.url, j.downloadId]))}`);
  });
  assert.ok(most <= 3, `${most} ran at once`);
  const all = await worker.evaluate(async () => (await chrome.storage.session.get('jobs')).jobs);
  assert.deepEqual(all.map((j) => j.status), Array(5).fill('done'));
  await ui.close();

  const again = await open(query);
  await again.popup.waitForFunction(() => document.querySelectorAll('.item .go[data-state=done]').length === 5);
  assert.doesNotMatch(await worker.evaluate(async () => JSON.stringify((await chrome.storage.local.get('history')).history)), /http|m3u8/);
  await again.popup.evaluate(() => document.querySelector('#forget').click());
  await again.popup.waitForFunction(() => document.querySelectorAll('.item .go[data-state=new]').length === 5);
  await again.close();
});

test('popup screenshot', async () => {
  const ui = await open('get=/ts/master.m3u8,/split/master.m3u8&video=/film.mp4&title=Harbour%20at%20dawn');
  await ui.popup.waitForFunction(() => document.querySelectorAll('.item .go').length === 3);
  mkdirSync(path.join(here, '../dist'), { recursive: true });
  await ui.popup.evaluate(() => document.querySelector('#clear').click());
  await ui.popup.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'light' }]);
  await ui.popup.screenshot({ path: path.join(here, '../dist/popup.png'), fullPage: true });
  await ui.popup.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
  await ui.popup.screenshot({ path: path.join(here, '../dist/popup-dark.png'), fullPage: true });
  await ui.close();
});

// Real servers, real encoders. Run with REMOTE=1.
const remote = { skip: !process.env.REMOTE, timeout: 240_000 };

test('public HLS stream (Mux)', remote, async () => {
  const r = await save('get=https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8', { quality: '184p' });
  assert.equal(r.codecs, 'aac+h264');
  near(r.duration, 634, 3);
  assert.equal(r.errors, '');
});

test('public DASH stream (Akamai)', remote, async () => {
  const r = await save('get=https://dash.akamaized.net/akamai/bbb_30fps/bbb_30fps.mpd', { quality: '180p' });
  assert.equal(r.codecs, 'aac+h264');
  near(r.duration, 634, 4);
});
