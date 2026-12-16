// Opened briefly in a background tab to start one download with a save dialog. See pumpSaves().
const query = new URLSearchParams(location.search);
const result = await chrome.downloads.download({ url: query.get('url'), saveAs: true })
  .then((downloadId) => ({ downloadId }), (e) => ({ error: e.message }));
await chrome.runtime.sendMessage({ target: 'background', type: 'saver', id: query.get('id'), ...result });
