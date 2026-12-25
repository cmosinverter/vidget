// Chooses the save folder, or gives access to it again. Opened as a tab: a folder picker
// opened from the popup would close the popup, and asking for access needs a click.
import { getFolder, hasAccess, setFolder } from './lib/folder.js';

const t = (key, ...subs) => chrome.i18n.getMessage(key, subs.map(String)) || key;
const $ = (selector) => document.querySelector(selector);
const grant = new URLSearchParams(location.search).has('grant');

document.documentElement.lang = chrome.i18n.getUILanguage();

async function finish(handle) {
  const { settings } = await chrome.storage.local.get('settings');
  await chrome.storage.local.set({ settings: { ...settings, folder: handle.name } });
  await chrome.runtime.sendMessage({ target: 'background', type: 'folderReady' }).catch(() => {});
  window.close();
}

async function choose() {
  let handle;
  try {
    const current = await getFolder();
    handle = await showDirectoryPicker({ id: 'vidget', mode: 'readwrite', startIn: current ?? 'downloads' });
  } catch (e) {
    if (e.name === 'AbortError') return; // closed the picker
    throw e;
  }
  if (!(await hasAccess(handle)) && (await handle.requestPermission({ mode: 'readwrite' })) !== 'granted') return;
  await setFolder(handle);
  await finish(handle);
}

async function allow(handle) {
  if ((await handle.requestPermission({ mode: 'readwrite' })) === 'granted') await finish(handle);
}

const handle = grant ? await getFolder() : null;
if (handle) {
  $('#heading').textContent = t('folderAllowTitle');
  $('#text').textContent = t('folderAllowText', handle.name);
  $('#go').textContent = t('folderAllow');
  $('#go').onclick = () => allow(handle).catch(console.error);
  $('#other').hidden = false;
  $('#other').textContent = t('folderChooseOther');
  $('#other').onclick = () => choose().catch(console.error);
} else {
  $('#heading').textContent = t('folderChooseTitle');
  $('#text').textContent = t('folderChooseText');
  $('#go').textContent = t('folderChoose');
  $('#go').onclick = () => choose().catch(console.error);
}
