// Offscreen page: fetches the pieces to disk, joins them, hands the file to the background worker.
import { parseHls } from './lib/hls.js';
import { parseDash } from './lib/dash.js';
import { Downloader } from './lib/downloader.js';
import { convert } from './lib/convert.js';
import { createNamedFile, removeNamedFiles } from './lib/named-file.js';
import { safeFilename } from './lib/media.js';
import { getFolder, writeToFolder } from './lib/folder.js';

const jobs = new Map(); // id -> { abort, stop, dir, blobUrl, pending }

async function toBackground(msg) {
  const r = await chrome.runtime.sendMessage({ target: 'background', ...msg });
  if (r && !r.ok) throw new Error(r.error);
  return r?.value;
}

// Anything on disk when this page opens was left behind by a crash.
const root = (async () => {
  const fs = await navigator.storage.getDirectory();
  await fs.removeEntry('jobs', { recursive: true }).catch(() => {});
  await removeNamedFiles().catch(() => {});
  return fs.getDirectoryHandle('jobs', { create: true });
})();

async function cleanUp(id) {
  const state = jobs.get(id);
  if (!state) return;
  jobs.delete(id);
  if (state.blobUrl) URL.revokeObjectURL(state.blobUrl);
  await (await root).removeEntry(id, { recursive: true }).catch(() => {});
  await removeNamedFiles(id).catch(() => {});
}

async function getManifest(url, signal) {
  const res = await fetch(url, { credentials: 'include', cache: 'no-store', signal });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return { text: await res.text(), base: res.url };
}

/** Returns one loader per track. Each loader re-reads the manifest, which live streams need. */
function trackLoaders(source, signal) {
  if (source.kind === 'direct') {
    const segment = { url: source.url, range: null, duration: 0, map: null, key: null, seq: 0, part: 0 };
    return [async () => ({ segments: [segment], live: false })];
  }
  if (source.kind === 'hls') {
    const urls = [source.variant, source.audio].filter(Boolean);
    return urls.map((url) => async () => {
      const { text, base } = await getManifest(url, signal);
      const list = parseHls(text, base);
      if (list.drm) throw new Error('protected');
      return list;
    });
  }
  const pick = (kind, key) => async () => {
    const { text, base } = await getManifest(source.url, signal);
    const mpd = parseDash(text, base);
    if (mpd.drm) throw new Error('protected');
    const track = mpd[kind].find((t) => t.key === key);
    if (!track) throw new Error('That quality is no longer offered');
    return { segments: track.segments, live: mpd.live, targetDuration: mpd.targetDuration };
  };
  return source.audioOnly
    ? [pick('audio', source.variant)]
    : [pick('video', source.variant), ...(source.audio ? [pick('audio', source.audio)] : [])];
}

async function run(job) {
  const { id, source } = job;
  const abort = new AbortController();
  const stop = new AbortController(); // ends a live recording and keeps the result
  const state = { abort, stop };
  jobs.set(id, state);

  let lastSent = 0;
  const report = (patch, force) => {
    if (!force && performance.now() - lastSent < 400) return;
    lastSent = performance.now();
    toBackground({ type: 'progress', id, patch }).catch(() => {});
  };

  try {
    const dir = await (await root).getDirectoryHandle(id, { create: true });
    const allowed = new Set([new URL(source.url).hostname]);
    const prepare = async (urls) => {
      const fresh = urls.filter((u) => !allowed.has(new URL(u).hostname));
      if (!fresh.length) return;
      await toBackground({ type: 'headers', urls: fresh, source });
      for (const u of fresh) allowed.add(new URL(u).hostname);
    };
    if (source.kind === 'hls') await prepare([source.variant, source.audio].filter(Boolean));

    const downloaders = trackLoaders(source, abort.signal).map((load, n) => new Downloader({
      load, dir, prefix: `t${n}`, prepare, signal: abort.signal, stopSignal: stop.signal, onProgress: update,
    }));
    const started = performance.now();
    function update() {
      const sum = (k) => downloaders.reduce((t, d) => t + d[k], 0);
      const seconds = (performance.now() - started) / 1000;
      const live = downloaders.some((d) => d.live);
      report({
        status: live ? 'recording' : 'downloading', live, bytes: sum('bytes'),
        speed: sum('bytes') / Math.max(seconds, 0.5),
        progress: live ? null : sum('fraction') / downloaders.length,
        recorded: Math.max(...downloaders.map((d) => d.recorded)),
      });
    }
    // If one track fails, stop the other instead of leaving it running.
    const tracks = await Promise.all(downloaders.map((d) => d.run().catch((e) => { abort.abort(e); throw e; })));

    let result;
    if (job.format === 'original') {
      result = { file: await tracks[0][0].handle.getFile(), ext: source.ext };
    } else {
      report({ status: 'converting', progress: 0, speed: 0, live: false }, true);
      result = await convert({
        tracks, dir, format: job.format, audioOnly: source.audioOnly, signal: abort.signal,
        onProgress: (p) => report({ status: 'converting', progress: p }),
      });
    }
    abort.signal.throwIfAborted();
    if (job.folder) {
      report({ status: 'saving' }, true);
      state.pending = { file: result.file, name: safeFilename(job.title, result.ext), ext: result.ext, note: result.note ?? null };
      await saveToFolder(id);
      return;
    }
    let url = null;
    if (job.askWhere) {
      report({ status: 'saving' }, true);
      url = await createNamedFile(id, safeFilename(job.title, result.ext), result.file).catch((e) => {
        console.warn('Named file unavailable, the dialog will open in Downloads', e);
        return null;
      });
      abort.signal.throwIfAborted();
    }
    const named = !!url;
    if (!named) url = state.blobUrl = URL.createObjectURL(result.file);
    await toBackground({ type: 'finished', id, url, named, ext: result.ext, note: result.note ?? null });
  } catch (e) {
    const reason = abort.signal.aborted && abort.signal.reason instanceof Error ? abort.signal.reason : e;
    console.error('Job failed', reason);
    await cleanUp(id);
    await toBackground({ type: 'failed', id, error: reason?.message || String(reason) }).catch(() => {});
  }
}

/** Writes a finished file into the chosen folder, or asks the background worker to get access first. */
async function saveToFolder(id) {
  const state = jobs.get(id);
  if (!state?.pending || state.writing) return;
  const { file, name, ext, note } = state.pending;
  state.writing = true;
  try {
    const dir = await getFolder();
    if (!dir) { // the folder was taken out of Settings meanwhile: save the usual way
      state.pending = null;
      const url = state.blobUrl = URL.createObjectURL(file);
      await toBackground({ type: 'finished', id, url, named: false, ext, note });
      return;
    }
    const saved = await writeToFolder(dir, name, file).catch((e) => {
      if (e.name === 'NotAllowedError') return null;
      throw e;
    });
    state.abort.signal.throwIfAborted();
    if (saved == null) {
      await toBackground({ type: 'needsAccess', id });
      return;
    }
    state.pending = null;
    await toBackground({ type: 'savedToFolder', id, name: saved, folder: dir.name, bytes: file.size, note });
  } finally {
    state.writing = false;
  }
}

async function retrySaves() {
  await Promise.all([...jobs.keys()].map((id) => saveToFolder(id).catch(async (e) => {
    console.error('Saving to the folder failed', e);
    await cleanUp(id);
    await toBackground({ type: 'failed', id, error: e?.message || String(e) }).catch(() => {});
  })));
}

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.target !== 'offscreen') return false;
  if (msg.type === 'run') run(msg.job);
  if (msg.type === 'retrySaves') retrySaves();
  if (msg.type === 'stop') jobs.get(msg.id)?.stop.abort();
  if (msg.type === 'cancel') {
    jobs.get(msg.id)?.abort.abort();
    cleanUp(msg.id).then(() => reply(true));
    return true;
  }
  if (msg.type === 'release') {
    cleanUp(msg.id).then(() => reply(true));
    return true;
  }
  reply(true);
  return false;
});
