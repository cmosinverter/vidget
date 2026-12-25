// Service worker: spots media in network traffic, keeps the per-tab lists, and runs jobs.
import { analyze } from './lib/analyze.js';
import { classify, historyKeys, isExcluded, safeFilename, sizeOf, visibleItems } from './lib/media.js';

const MAX_ITEMS = 80;
const MAX_RUNNING = 3;
const MAX_HISTORY = 5000;
const ACTIVE = new Set(['queued', 'starting', 'downloading', 'recording', 'converting', 'saving']);
const DEFAULTS = { format: 'mp4', minSizeKb: 200, askWhere: false, folder: null };

// ---------- state (mirrored to session storage, since the worker can be stopped any time) ----------

const tabs = new Map(); // tabId -> { items: [] }
let jobs = [];
let settings = DEFAULTS;
let history = new Set(); // hashes of what was downloaded before, oldest first

const ready = (async () => {
  const [session, local] = await Promise.all([chrome.storage.session.get(), chrome.storage.local.get(['settings', 'history'])]);
  history = new Set(local.history);
  settings = { ...DEFAULTS, ...local.settings };
  jobs = session.jobs ?? [];
  for (const [k, v] of Object.entries(session)) if (k.startsWith('tab:')) tabs.set(Number(k.slice(4)), v);
  const inPage = (j) => ACTIVE.has(j.status) && j.status !== 'queued' && !j.native;
  if (jobs.some(inPage) && !(await chrome.offscreen.hasDocument())) {
    for (const j of jobs) if (inPage(j)) Object.assign(j, { status: 'error', error: 'interrupted' });
    saveJobs();
  }
  pump();
})();

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.settings) {
    settings = { ...DEFAULTS, ...changes.settings.newValue };
    for (const tabId of tabs.keys()) updateBadge(tabId);
  }
});

const saveJobs = () => chrome.storage.session.set({ jobs });

function saveTab(tabId) {
  updateBadge(tabId);
  return chrome.storage.session.set({ [`tab:${tabId}`]: tabs.get(tabId) });
}

const listFor = (tabId) => visibleItems(tabs.get(tabId)?.items ?? [], { minSize: settings.minSizeKb * 1024 })
  .filter((i) => i.status !== 'error');

function updateBadge(tabId) {
  const n = listFor(tabId).length;
  chrome.action.setBadgeText({ tabId, text: n ? String(n) : '' }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ tabId, color: '#F2B632' }).catch(() => {});
  chrome.action.setBadgeTextColor({ tabId, color: '#1B1830' }).catch(() => {});
}

// ---------- detection ----------

const FILTER = { urls: ['http://*/*', 'https://*/*'], types: ['main_frame', 'media', 'xmlhttprequest', 'object', 'other'] };
const requestHeaders = new Map(); // requestId -> headers the site's player sent

chrome.webRequest.onSendHeaders.addListener((d) => {
  if (d.tabId < 0 || d.type === 'main_frame') return;
  const keep = {};
  for (const h of d.requestHeaders ?? []) {
    const name = h.name.toLowerCase();
    if (name === 'referer' || name === 'origin' || name === 'authorization') keep[name] = h.value;
  }
  requestHeaders.set(d.requestId, keep);
  if (requestHeaders.size > 500) requestHeaders.delete(requestHeaders.keys().next().value);
}, FILTER, ['requestHeaders', 'extraHeaders']);

chrome.webRequest.onErrorOccurred.addListener((d) => requestHeaders.delete(d.requestId), FILTER);

chrome.webRequest.onResponseStarted.addListener(async (d) => {
  if (d.tabId < 0) return;
  const sent = requestHeaders.get(d.requestId) ?? {};
  requestHeaders.delete(d.requestId);
  const headers = Object.fromEntries((d.responseHeaders ?? []).map((h) => [h.name.toLowerCase(), h.value ?? '']));
  await ready;

  if (d.type === 'main_frame') {
    if (/^attachment/i.test(headers['content-disposition'] ?? '')) return; // a download, not a new page
    tabs.set(d.tabId, { items: [] });
    saveTab(d.tabId);
  }
  if (d.statusCode < 200 || d.statusCode >= 300) return;
  const found = classify(d.url, headers['content-type']);
  if (found) {
    await addItem(d.tabId, {
      ...found, url: d.url, size: sizeOf(headers), headers: sent, viaScript: d.type === 'xmlhttprequest',
    }, d.initiator);
  }
}, FILTER, ['responseHeaders', 'extraHeaders']);

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await ready;
  // The save page was closed before it could start the download.
  const orphan = jobs.find((j) => j.saverTab === tabId && j.downloadId == null && ACTIVE.has(j.status));
  if (orphan) {
    patchJob(orphan.id, { status: 'canceled' });
    release(orphan.id);
  }
  tabs.delete(tabId);
  chrome.storage.session.remove(`tab:${tabId}`);
});

async function addItem(tabId, found, initiator) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || isExcluded(tab.url, initiator, found.url)) return;
  const entry = tabs.get(tabId) ?? { items: [] };
  tabs.set(tabId, entry);

  const known = entry.items.find((i) => i.url === found.url);
  if (known) {
    if (!known.size && found.size) { known.size = found.size; await saveTab(tabId); }
    return;
  }
  const item = {
    id: crypto.randomUUID(), time: Date.now(), pageUrl: tab.url, title: tab.title ?? '',
    incognito: tab.incognito, status: found.kind === 'direct' ? 'ok' : 'pending', headers: {}, ...found,
  };
  entry.items.push(item);
  if (entry.items.length > MAX_ITEMS) entry.items.shift();
  await saveTab(tabId);
  if (item.status !== 'pending') return;

  try {
    Object.assign(item, await analyze(item.kind, item.url, (url) => fetchText(url, item)), { status: 'ok' });
  } catch (e) {
    console.warn('Could not read manifest', item.url, e);
    item.status = 'error';
  }
  if (tabs.get(tabId) === entry) await saveTab(tabId);
}

async function fetchText(url, item) {
  await applyHeaders([url], item);
  const res = await fetch(url, { credentials: 'include', signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return { text: await res.text(), finalUrl: res.url };
}

/** Videos the page already had cached never hit the network, so look at the page itself too. */
async function scanPage(tabId) {
  const frames = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: () => ({
      image: document.querySelector('meta[property="og:image"]')?.content ?? '',
      media: [...document.querySelectorAll('video, audio')].map((el) => ({
        url: el.currentSrc || el.src || el.querySelector('source')?.src || '',
        poster: el.poster || '', audio: el.tagName === 'AUDIO',
      })),
    }),
  }).catch(() => []);
  const results = frames.map((f) => f.result).filter(Boolean);
  for (const m of results.flatMap((r) => r.media)) {
    if (!/^https?:/.test(m.url)) continue;
    const found = classify(m.url) ?? classify(m.url, m.audio ? 'audio/mp4' : 'video/mp4');
    // Streams are analysed in the background; the popup updates when that finishes.
    if (found) {
      const adding = addItem(tabId, { ...found, url: m.url });
      if (found.kind === 'direct') await adding;
    }
  }
  const media = results.flatMap((r) => r.media);
  const main = results[0]?.image || media.find((m) => m.poster)?.poster || '';
  return { main, posters: Object.fromEntries(media.filter((m) => m.poster).map((m) => [m.url, m.poster])) };
}

// ---------- request headers ----------
// Many hosts only answer when Referer/Origin match their page. fetch() can't set those,
// so a session rule sets them on requests made by this extension, and only those.

let ruleLock = Promise.resolve();

function applyHeaders(urls, { headers = {}, url: sourceUrl }) {
  const run = async () => {
    const hosts = [...new Set(urls.map((u) => new URL(u).hostname))];
    const sourceHost = new URL(sourceUrl).hostname;
    const rules = await chrome.declarativeNetRequest.getSessionRules();
    let nextId = Math.max(0, ...rules.map((r) => r.id)) + 1;
    const addRules = [];
    const removeRuleIds = [];
    for (const host of hosts) {
      const set = (header, value) => (value
        ? { header, operation: 'set', value } : { header, operation: 'remove' });
      const requestHeadersList = [set('referer', headers.referer), set('origin', headers.origin)];
      // Credentials go back only to the host that originally received them.
      if (headers.authorization && host === sourceHost) requestHeadersList.push(set('authorization', headers.authorization));
      const old = rules.find((r) => r.condition.requestDomains?.[0] === host);
      if (old && JSON.stringify(old.action.requestHeaders) === JSON.stringify(requestHeadersList)) continue;
      if (old) removeRuleIds.push(old.id);
      addRules.push({
        id: old?.id ?? nextId++,
        action: { type: 'modifyHeaders', requestHeaders: requestHeadersList },
        condition: { initiatorDomains: [chrome.runtime.id], requestDomains: [host], resourceTypes: ['xmlhttprequest', 'other'] },
      });
    }
    if (addRules.length) await chrome.declarativeNetRequest.updateSessionRules({ addRules, removeRuleIds });
  };
  ruleLock = ruleLock.then(run, run);
  return ruleLock;
}

// ---------- jobs ----------

// Opening and closing take turns. hasDocument() is already true while the page is still
// loading, so a second job must wait for the first one's page rather than message it early.
let pageLock = Promise.resolve();
function withPageLock(task) {
  const result = pageLock.then(task);
  pageLock = result.catch(() => {});
  return result;
}

const ensureOffscreen = () => withPageLock(async () => {
  if (await chrome.offscreen.hasDocument()) return;
  await chrome.offscreen.createDocument({
    url: 'offscreen.html',
    reasons: ['BLOBS', 'WORKERS'],
    justification: 'Joins and converts downloaded video pieces into one file.',
  });
});

const closeOffscreenIfIdle = () => withPageLock(async () => {
  if (jobs.some((j) => ACTIVE.has(j.status) && !j.native)) return;
  if (await chrome.offscreen.hasDocument()) await chrome.offscreen.closeDocument().catch(() => {});
});

const toOffscreen = (msg) => chrome.runtime.sendMessage({ target: 'offscreen', ...msg });

function patchJob(id, patch) {
  const job = jobs.find((j) => j.id === id);
  if (!job) return null;
  const wasActive = ACTIVE.has(job.status);
  Object.assign(job, patch);
  if (wasActive && !ACTIVE.has(job.status)) {
    if (job.saverTab) chrome.tabs.remove(job.saverTab).catch(() => {});
    job.saverTab = null;
    job.pendingSave = null;
    pump();
    pumpSaves();
  }
  saveJobs();
  return job;
}

/** Starts queued jobs, oldest first. A live recording can run for hours, so it takes no slot. */
function pump() {
  const running = () => jobs.filter((j) => ACTIVE.has(j.status) && j.status !== 'queued' && !j.live && !j.waitingAccess).length;
  for (const job of jobs.filter((j) => j.status === 'queued').reverse()) {
    if (!job.live && running() >= MAX_RUNNING) continue;
    job.status = 'starting';
    runJob(job);
  }
}

async function remember(job) {
  if (job.live || job.incognito) return;
  for (const k of job.keys) { history.delete(k); history.add(k); }
  history = new Set([...history].slice(-MAX_HISTORY));
  await chrome.storage.local.set({ history: [...history] });
}

async function itemState(item) {
  const keys = await historyKeys(item);
  if (jobs.some((j) => ACTIVE.has(j.status) && j.keys.some((k) => keys.includes(k)))) return 'active';
  return keys.some((k) => history.has(k)) ? 'done' : 'new';
}

async function startJob({ tabId, itemId, variant, audio, format }) {
  const item = tabs.get(tabId)?.items.find((i) => i.id === itemId);
  if (!item) throw new Error('That video is no longer in the list');
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  const title = tab && tab.url === item.pageUrl ? tab.title : item.title;
  const chosen = item.variants?.find((v) => v.key === variant);
  const job = {
    id: crypto.randomUUID(), created: Date.now(), status: 'queued', progress: 0, bytes: 0,
    title: title || new URL(item.url).pathname.split('/').pop(), quality: chosen?.label ?? '',
    live: !!item.live, format, incognito: !!item.incognito, keys: await historyKeys(item),
    source: {
      kind: item.kind, url: item.url, headers: item.headers, ext: item.ext, audioOnly: !!(chosen?.audioOnly ?? item.audio),
      variant: chosen?.key ?? null, audio: audio ?? null,
    },
  };
  jobs.unshift(job);
  jobs = jobs.filter((j, i) => i < 30 || ACTIVE.has(j.status));
  pump();
  await saveJobs();
}

async function runJob(job) {
  try {
    // A chosen folder is written by the offscreen page, so even original files go through it.
    job.folder = !!settings.folder;
    job.askWhere = settings.askWhere && !job.folder;
    // Asking where to save needs the named-file route below, see saveFinished.
    if (job.format === 'original' && !job.viaFetch && !job.askWhere && !job.folder) {
      job.native = true;
      job.downloadId = await chrome.downloads.download({
        url: job.source.url, filename: safeFilename(job.title, job.source.ext), saveAs: false,
      });
      if (job.status === 'canceled') { await chrome.downloads.cancel(job.downloadId); return; }
      patchJob(job.id, { status: 'saving' });
      // A cached or tiny file can finish before its id is recorded.
      const [d] = await chrome.downloads.search({ id: job.downloadId });
      if (d && d.state !== 'in_progress') await downloadSettled(d.id, d.state, d.error);
      return;
    }
    job.native = false;
    await applyHeaders([job.source.url], job.source);
    await ensureOffscreen();
    if (!ACTIVE.has(job.status)) return await closeOffscreenIfIdle(); // canceled while starting
    await toOffscreen({ type: 'run', job });
  } catch (e) {
    if (!ACTIVE.has(job.status)) return;
    const canceled = /cancell?ed/i.test(e.message);
    patchJob(job.id, canceled ? { status: 'canceled' } : { status: 'error', error: e.message });
  }
}

// A named file's URL only works when a page starts the download, so a background tab does it.
// One at a time: several save dialogs at once would pile up on each other.
async function pumpSaves() {
  if (jobs.some((j) => j.saverTab)) return;
  const job = jobs.findLast((j) => j.pendingSave && ACTIVE.has(j.status));
  if (!job) return;
  job.saverTab = -1; // reserved while the tab opens
  try {
    const query = new URLSearchParams({ id: job.id, url: job.pendingSave });
    const tab = await chrome.tabs.create({ url: `saver.html?${query}`, active: false });
    if (ACTIVE.has(job.status)) patchJob(job.id, { saverTab: tab.id, pendingSave: null });
    else await chrome.tabs.remove(tab.id).catch(() => {});
  } catch (e) {
    patchJob(job.id, { status: 'error', error: e.message });
    await release(job.id);
  }
}

async function saveFinished({ id, url, named, ext, note }) {
  const job = jobs.find((j) => j.id === id);
  if (!job || !ACTIVE.has(job.status)) { await release(id); return; }
  // When an extension passes a filename, Chrome always opens the save dialog in Downloads.
  // Without one it opens in the folder used last time, and takes the name from the URL.
  if (named) {
    patchJob(id, { status: 'saving', note, pendingSave: url });
    await pumpSaves();
    return;
  }
  try {
    const downloadId = await chrome.downloads.download({
      url, saveAs: !!job.askWhere, filename: safeFilename(job.title, ext),
    });
    patchJob(id, { status: 'saving', downloadId, note });
    // A small file can finish before its id is recorded.
    const [d] = await chrome.downloads.search({ id: downloadId });
    if (d && d.state !== 'in_progress') await downloadSettled(downloadId, d.state, d.error);
  } catch (e) {
    patchJob(id, /cancell?ed/i.test(e.message) ? { status: 'canceled' } : { status: 'error', error: e.message });
    await release(id);
  }
}

// Access to the chosen folder can lapse when Chrome restarts, and asking again needs a click.
let grantTab = null;
async function askForFolderAccess() {
  if (grantTab != null && await chrome.tabs.get(grantTab).then(() => true, () => false)) {
    await chrome.tabs.update(grantTab, { active: true }).catch(() => {});
    return;
  }
  grantTab = (await chrome.tabs.create({ url: 'folder.html?grant' })).id;
}

async function release(id) {
  if (await chrome.offscreen.hasDocument()) await toOffscreen({ type: 'release', id }).catch(() => {});
  await closeOffscreenIfIdle();
}

async function downloadSettled(downloadId, state, error) {
  const job = jobs.find((j) => j.downloadId === downloadId && ACTIVE.has(j.status));
  if (!job) return;
  if (state === 'complete') {
    const [d] = await chrome.downloads.search({ id: downloadId });
    await remember(job);
    patchJob(job.id, { status: 'done', progress: 1, bytes: d?.fileSize || job.bytes });
  } else if (error === 'USER_CANCELED') {
    patchJob(job.id, { status: 'canceled' });
  } else if (job.native && /^(SERVER|NETWORK)_/.test(error ?? '')) {
    // Usually a site that checks Referer. Our own fetch can send it.
    patchJob(job.id, { status: 'starting', viaFetch: true, native: false, downloadId: null });
    runJob(job);
    return;
  } else {
    patchJob(job.id, { status: 'error', error: error ?? 'Download failed' });
  }
  if (!job.native) await release(job.id);
}

chrome.downloads.onChanged.addListener(async (d) => {
  if (!d.state || d.state.current === 'in_progress') return;
  await ready;
  await downloadSettled(d.id, d.state.current, d.error?.current);
});

// ---------- messages ----------

const handlers = {
  // From the popup
  async list({ tabId, scan }) {
    const thumbs = scan ? await scanPage(tabId) : null;
    const items = await Promise.all(listFor(tabId).map(async ({ headers, patterns, children, ...i }) => (
      { ...i, state: await itemState(i) })));
    return { items, thumbs };
  },
  async start({ picks }) {
    for (const pick of picks) await startJob(pick);
  },
  async forget() {
    history = new Set();
    await chrome.storage.local.remove('history');
  },
  async cancel({ id }) {
    const job = jobs.find((j) => j.id === id);
    if (!job) return;
    const { downloadId } = job;
    patchJob(id, { status: 'canceled' });
    if (downloadId != null) await chrome.downloads.cancel(downloadId).catch(() => {});
    if (!job.native && await chrome.offscreen.hasDocument()) {
      await toOffscreen({ type: 'cancel', id }).catch(() => {});
      await closeOffscreenIfIdle();
    }
  },
  stop: ({ id }) => toOffscreen({ type: 'stop', id }),
  async retry({ id }) {
    patchJob(id, {
      status: 'queued', progress: 0, bytes: 0, error: null, downloadId: null, note: null, savedAs: null, waitingAccess: false,
    });
    pump();
  },
  show: ({ id }) => {
    const job = jobs.find((j) => j.id === id);
    if (job?.downloadId != null) chrome.downloads.show(job.downloadId);
  },
  async clear() {
    jobs = jobs.filter((j) => ACTIVE.has(j.status));
    await saveJobs();
  },
  askAccess: () => askForFolderAccess(),
  // From the folder page, once the folder can be written to
  async folderReady() {
    grantTab = null;
    const waiting = jobs.filter((j) => j.waitingAccess && ACTIVE.has(j.status));
    for (const j of waiting) patchJob(j.id, { waitingAccess: false });
    if (waiting.length && await chrome.offscreen.hasDocument()) await toOffscreen({ type: 'retrySaves' });
  },
  // From the save page
  async saver({ id, downloadId, error }) {
    const job = jobs.find((j) => j.id === id);
    if (!job || !ACTIVE.has(job.status)) {
      if (downloadId != null) await chrome.downloads.cancel(downloadId).catch(() => {});
      return;
    }
    if (error) {
      patchJob(id, /cancell?ed/i.test(error) ? { status: 'canceled' } : { status: 'error', error });
      await release(id);
      return;
    }
    patchJob(id, { downloadId });
    const [d] = await chrome.downloads.search({ id: downloadId });
    if (d && d.state !== 'in_progress') await downloadSettled(downloadId, d.state, d.error);
  },
  // From the offscreen page
  headers: ({ urls, source }) => applyHeaders(urls, source),
  progress({ id, patch }) {
    const job = jobs.find((j) => j.id === id);
    if (job && ACTIVE.has(job.status)) patchJob(id, patch);
  },
  finished: saveFinished,
  async needsAccess({ id }) {
    const job = jobs.find((j) => j.id === id);
    if (!job || !ACTIVE.has(job.status)) return;
    patchJob(id, { status: 'saving', waitingAccess: true });
    pump(); // a file waiting for access takes no slot
    await askForFolderAccess();
  },
  async savedToFolder({ id, name, folder, bytes, note }) {
    const job = jobs.find((j) => j.id === id);
    if (job && ACTIVE.has(job.status)) {
      await remember(job);
      patchJob(id, { status: 'done', progress: 1, bytes, note, savedAs: name, savedIn: folder, waitingAccess: false });
    }
    await release(id);
  },
  async failed({ id, error }) {
    const job = jobs.find((j) => j.id === id);
    if (job && ACTIVE.has(job.status)) patchJob(id, { status: 'error', error });
    await closeOffscreenIfIdle();
  },
};

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg.target !== 'background' || !Object.hasOwn(handlers, msg.type)) return false;
  ready.then(() => handlers[msg.type](msg)).then(
    (value) => reply({ ok: true, value }),
    (e) => reply({ ok: false, error: e.message }),
  );
  return true;
});
