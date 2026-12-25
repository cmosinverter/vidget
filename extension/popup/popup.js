const t = (key, ...subs) => chrome.i18n.getMessage(key, subs.map(String)) || key;
const $ = (selector) => document.querySelector(selector);
import { clearFolder } from '../lib/folder.js';

const DEFAULTS = { format: 'mp4', minSizeKb: 200, askWhere: false, folder: null };
const ACTIVE = new Set(['queued', 'starting', 'downloading', 'recording', 'converting', 'saving']);

/** Builds an element. Page titles only ever arrive as text, never as HTML. */
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c != null));
  return node;
}

async function send(type, data = {}) {
  const r = await chrome.runtime.sendMessage({ target: 'background', type, ...data });
  if (!r?.ok) throw new Error(r?.error ?? 'No response');
  return r.value;
}

const size = (bytes) => {
  if (!bytes) return '';
  const units = ['KB', 'MB', 'GB'];
  let n = bytes / 1024, u = 0;
  while (n >= 1000 && u < 2) { n /= 1024; u++; }
  return `${n.toFixed(u && n < 100 ? 1 : 0)} ${units[u]}`;
};

const clock = (seconds) => {
  if (!seconds) return '';
  const s = Math.round(seconds);
  const two = (n) => String(n).padStart(2, '0');
  return s >= 3600 ? `${Math.floor(s / 3600)}:${two(Math.floor(s / 60) % 60)}:${two(s % 60)}` : `${Math.floor(s / 60)}:${two(s % 60)}`;
};

// When opened as a full page (tests do this) the tab comes from the URL.
const tabId = Number(new URLSearchParams(location.search).get('tab'))
  || (await chrome.tabs.query({ active: true, currentWindow: true }))[0]?.id;
let settings = { ...DEFAULTS, ...(await chrome.storage.local.get('settings')).settings };
let thumbs = { main: '', posters: {} };

document.documentElement.lang = chrome.i18n.getUILanguage();
for (const node of document.querySelectorAll('[data-i18n]')) node.textContent = t(node.dataset.i18n);

// ---------- found media ----------

const choices = new Map(); // item id -> what the user picked, so a refresh keeps it
const cards = new Map(); // item id -> { pick(), setState(), box } for cards that can be downloaded

function audioOptions(item, variant) {
  const all = item.audios ?? [];
  if (variant?.audioOnly) return [];
  return all.some((a) => a.group) ? all.filter((a) => a.group === variant?.audioGroup) : all;
}

function renderItem(item) {
  const picked = choices.get(item.id) ?? {};
  choices.set(item.id, picked);
  const variants = item.variants ?? [];
  const direct = item.kind === 'direct';

  const image = thumbs.posters[item.url] || thumbs.main;
  const typeName = direct ? item.ext.toUpperCase() : item.kind.toUpperCase();
  const thumb = el('div', { className: 'thumb' }, typeName);
  if (image && !item.audio) {
    const img = el('img', { src: image, alt: '', referrerPolicy: 'no-referrer' });
    img.onload = () => thumb.replaceChildren(img);
  }

  const meta = el('p', { className: 'meta' });
  const card = el('article', { className: 'item' },
    el('div', { className: 'about' }, thumb, el('div', { className: 'words' },
      el('p', { className: 'title', title: item.url }, item.title || new URL(item.url).pathname.split('/').pop()), meta)));

  const setMeta = (bytes) => {
    const facts = [typeName, item.live ? '' : clock(item.duration), bytes, new URL(item.url).hostname].filter(Boolean);
    meta.replaceChildren(...(item.live ? [el('span', { className: 'live' }, t('live')), ' · '] : []), facts.join(' · '));
  };
  setMeta(size(item.size));

  if (item.status === 'pending') { meta.textContent = t('reading'); return card; }
  if (item.drm) { meta.textContent = t('protected'); return card; }

  const quality = el('select', { name: 'quality', ariaLabel: t('quality') },
    ...variants.map((v) => new Option(v.label || t('defaultQuality'), v.key)));
  if (picked.variant) quality.value = picked.variant;
  const audio = el('select', { name: 'audio', ariaLabel: t('audioTrack') });
  const format = el('select', { name: 'format', ariaLabel: t('format') });
  const go = el('button', { className: 'go', type: 'button' });
  const box = item.live ? null : el('input', { type: 'checkbox', className: 'pick', ariaLabel: t('select') });
  if (box) {
    box.checked = !!picked.selected;
    box.onchange = () => { picked.selected = box.checked; renderBatch(); };
    card.firstChild.prepend(box);
  }
  const handle = {
    box,
    state: 'new',
    pick: () => ({ tabId, itemId: item.id, variant: quality.value || null, audio: audio.value || null, format: format.value }),
    setState(state) {
      handle.state = state;
      go.dataset.state = state;
      go.disabled = state === 'active';
      go.textContent = state === 'active' ? t(item.live ? 'recordingNow' : 'downloadingNow')
        : state === 'done' ? `✓ ${t('downloaded')}` : t(item.live ? 'record' : 'download');
      go.title = state === 'done' ? t('downloadAgain') : '';
      if (box) {
        box.disabled = state === 'active';
        if (box.disabled) box.checked = picked.selected = false;
      }
    },
  };
  cards.set(item.id, handle);

  const formats = direct ? [['original', t('original')]] : [];
  const addFormats = (audioOnly) => {
    const list = [...formats, ...(audioOnly ? ['mp3', 'm4a'] : ['mp4', 'mkv', 'webm', 'mp3', 'm4a']).map((f) => [f, f === 'webm' ? 'WebM' : f.toUpperCase()])];
    format.replaceChildren(...list.map(([value, label]) => new Option(label, value)));
    const wanted = picked.format ?? (direct ? 'original' : settings.format);
    format.value = list.some(([v]) => v === wanted) ? wanted : audioOnly ? 'm4a' : list[0][0];
  };

  const refresh = () => {
    const variant = variants.find((v) => v.key === quality.value);
    addFormats(!!(variant?.audioOnly ?? item.audio));
    const options = audioOptions(item, variant);
    audio.replaceChildren(...options.map((a) => new Option(a.label, a.key)));
    const preferred = options.find((a) => a.key === picked.audio) ?? options.find((a) => a.isDefault) ?? options[0];
    if (preferred) audio.value = preferred.key;
    audio.hidden = options.length < 2;
    if (variant?.bandwidth && item.duration && !item.live) setMeta(`≈ ${size(variant.bandwidth * item.duration / 8)}`);
  };
  quality.hidden = variants.length < 2;
  refresh();
  quality.onchange = () => { picked.variant = quality.value; refresh(); };
  audio.onchange = () => { picked.audio = audio.value; };
  format.onchange = () => { picked.format = format.value; };
  go.onclick = async () => {
    const before = handle.state;
    handle.setState('active');
    try {
      await send('start', { picks: [handle.pick()] });
    } catch (e) {
      handle.setState(before);
      meta.textContent = e.message;
    }
  };
  card.append(el('div', { className: 'choices' }, quality, audio, format, go));
  return card;
}

let shown = '';

function renderItems(items) {
  const menuOpen = document.activeElement?.tagName === 'SELECT' && $('#found').contains(document.activeElement);
  const signature = JSON.stringify([items.map(({ state, ...i }) => i), thumbs, settings.format]);
  if (signature !== shown && !menuOpen) { // rebuilding would close an open menu
    shown = signature;
    cards.clear();
    $('#found').replaceChildren(...(items.length ? items.map(renderItem) : [
      el('div', { className: 'empty' }, el('strong', {}, t('emptyTitle')), t('emptyHint')),
    ]));
  }
  for (const item of items) cards.get(item.id)?.setState(item.state);
  renderBatch();
}
$('#found').addEventListener('focusout', () => setTimeout(() => loadItems(), 0));

// ---------- several at once ----------

const selectable = () => [...cards.values()].filter((c) => c.box);
const isNew = (c) => c.state === 'new';

function renderBatch() {
  const all = selectable();
  const selected = all.filter((c) => c.box.checked);
  const fresh = all.filter(isNew);
  $('#batch').hidden = all.length < 2;
  $('#go-all').disabled = !selected.length;
  $('#go-all').textContent = t('downloadCount', selected.length);
  $('#pick-all').disabled = !fresh.length;
  $('#pick-all').checked = fresh.length > 0 && fresh.every((c) => c.box.checked);
}

$('#pick-all').onchange = (e) => {
  const { checked } = e.target; // renderBatch() updates the box itself while this loop runs
  for (const c of selectable().filter(isNew)) {
    c.box.checked = checked;
    c.box.onchange();
  }
};
$('#go-all').onclick = async () => {
  const selected = selectable().filter((c) => c.box.checked);
  const picks = selected.map((c) => c.pick());
  for (const c of selected) c.setState('active');
  renderBatch();
  await send('start', { picks }).catch(console.error);
  await loadItems();
};

async function loadItems(scan = false) {
  const r = await send('list', { tabId, scan });
  if (r.thumbs) thumbs = r.thumbs;
  renderItems(r.items);
}

// ---------- jobs ----------

const ERRORS = { protected: 'protected', interrupted: 'errInterrupted', empty: 'errEmpty', noaudio: 'errNoAudio' };

function errorText(error = '') {
  if (ERRORS[error]) return t(ERRORS[error]);
  if (error.startsWith('codec')) return t('errCodec');
  if (/^HTTP (401|403|404|410)|^SERVER_/.test(error)) return t('errRefused');
  if (/QuotaExceeded|quota|NO_SPACE/i.test(error)) return t('errSpace');
  if (/Failed to fetch|^NETWORK_|^HTTP/.test(error)) return t('errNetwork');
  return t('errOther', error);
}

function jobText(j) {
  const percent = `${Math.floor((j.progress ?? 0) * 100)}%`;
  switch (j.status) {
    case 'downloading': return [percent, size(j.bytes), j.speed ? `${size(j.speed)}/s` : ''].filter(Boolean).join(' · ');
    case 'recording': return [t('recording'), clock(j.recorded), size(j.bytes)].filter(Boolean).join(' · ');
    case 'converting': return t('converting', percent);
    case 'done': return [
      t('done'), size(j.bytes), j.savedIn ? t('savedIn', j.savedIn) : '', j.note === 'skipped' ? t('noteSkipped') : '',
    ].filter(Boolean).join(' · ');
    case 'saving': return j.waitingAccess ? t('waitingAccess') : t('saving');
    case 'error': return errorText(j.error);
    default: return t(j.status);
  }
}

const rows = new Map(); // updated in place, so buttons stay clickable while progress ticks

function renderJobs(jobs = []) {
  $('#jobs').hidden = !jobs.length;
  $('#clear').hidden = jobs.every((j) => ACTIVE.has(j.status));
  for (const [id, row] of rows) if (!jobs.some((j) => j.id === id)) { row.li.remove(); rows.delete(id); }
  jobs.forEach((job, i) => {
    let row = rows.get(job.id);
    if (!row) {
      const title = el('p', { className: 'title', title: job.title }, job.title);
      row = { head: el('div', { className: 'job-row' }, title), title, bar: el('progress', { max: 1 }), text: el('p', { className: 'meta' }) };
      row.li = el('li', {}, row.head, row.bar, row.text);
      rows.set(job.id, row);
    }
    if ($('#job-list').children[i] !== row.li) $('#job-list').insertBefore(row.li, $('#job-list').children[i] ?? null);
    const buttons = job.status + (job.waitingAccess ? ':wait' : '');
    if (row.buttons !== buttons) {
      row.buttons = buttons;
      row.li.dataset.status = job.status;
      const button = (label, type) => el('button', { className: 'quiet', type: 'button', onclick: () => send(type, { id: job.id }).catch(console.error) }, t(label));
      row.head.replaceChildren(row.title, ...{
        recording: [button('stopSave', 'stop'), button('cancel', 'cancel')],
        done: job.downloadId != null ? [button('show', 'show')] : [],
        ...(job.waitingAccess && { saving: [button('folderAllow', 'askAccess'), button('cancel', 'cancel')] }),
        error: [button('retry', 'retry')],
        canceled: [button('retry', 'retry')],
      }[job.status] ?? [button('cancel', 'cancel')]);
    }
    row.bar.hidden = !ACTIVE.has(job.status);
    if (['downloading', 'converting'].includes(job.status)) row.bar.value = job.progress ?? 0;
    else row.bar.removeAttribute('value');
    row.text.textContent = jobText(job);
  });
}

// ---------- settings ----------

const form = $('#settings');
form.format.value = settings.format;
form.minSizeKb.value = settings.minSizeKb;
form.askWhere.checked = settings.askWhere;
function showFolder() {
  $('#folder-name').textContent = settings.folder ?? t('chromeFolder');
  $('#folder-name').title = settings.folder ?? '';
  $('#folder-clear').hidden = !settings.folder;
  form.askWhere.disabled = !!settings.folder; // a chosen folder never asks
}
showFolder();
$('#folder-choose').onclick = () => chrome.tabs.create({ url: chrome.runtime.getURL('folder.html') });
$('#folder-clear').onclick = async () => {
  await clearFolder();
  settings = { ...settings, folder: null };
  await chrome.storage.local.set({ settings });
  showFolder();
};
form.onsubmit = (e) => e.preventDefault();
form.onchange = async () => {
  settings = {
    ...settings,
    format: form.format.value,
    minSizeKb: Math.max(0, Number(form.minSizeKb.value) || 0),
    askWhere: form.askWhere.checked,
  };
  await chrome.storage.local.set({ settings });
};
$('#settings-toggle').onclick = (e) => {
  form.hidden = !form.hidden;
  e.currentTarget.setAttribute('aria-expanded', String(!form.hidden));
};
$('#clear').onclick = () => send('clear');
$('#forget').onclick = () => send('forget').then(() => loadItems());

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'session' && changes.jobs) {
    renderJobs(changes.jobs.newValue);
    const statuses = (list) => (list ?? []).map((j) => j.id + ACTIVE.has(j.status)).join();
    if (statuses(changes.jobs.newValue) !== statuses(changes.jobs.oldValue)) loadItems();
  }
  if (area === 'local' && changes.settings) {
    settings = { ...DEFAULTS, ...changes.settings.newValue };
    showFolder();
  }
  if ((area === 'session' && changes[`tab:${tabId}`]) || (area === 'local' && changes.settings)) loadItems();
});

renderJobs((await chrome.storage.session.get('jobs')).jobs);
await loadItems(true);
document.body.dataset.ready = 'true';
