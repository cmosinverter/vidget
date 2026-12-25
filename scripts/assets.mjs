// Generates _locales/*/messages.json and the icon PNGs.
import { mkdir, writeFile } from 'node:fs/promises';
import puppeteer from 'puppeteer';

const ext = new URL('../extension/', import.meta.url);

// key: [English, Traditional Chinese]
const STRINGS = {
  appName: ['Vidget – Video Downloader', 'Vidget – 影片下載工具'],
  appDesc: ['Finds the videos playing on a page and saves them: files, HLS and DASH streams, and live recordings.', '找出網頁上播放的影片並儲存,支援一般檔案、HLS 與 DASH 串流,以及直播錄製。'],
  settings: ['Settings', '設定'],
  defaultFormat: ['Format for streams', '串流預設格式'],
  minSize: ['Hide files smaller than (KB)', '隱藏小於此大小的檔案 (KB)'],
  askWhere: ['Ask where to save each file', '每次詢問儲存位置'],
  saveTo: ['Save to', '儲存位置'],
  chromeFolder: ['Chrome’s download folder', 'Chrome 下載資料夾'],
  folderChoose: ['Choose folder…', '選擇資料夾…'],
  folderClear: ['Reset', '還原'],
  folderChooseTitle: ['Choose where Vidget saves', '選擇 Vidget 的儲存位置'],
  folderChooseText: ['Videos will be saved straight into this folder, without asking each time.', '影片會直接存進這個資料夾,不必每次選擇位置。'],
  folderAllowTitle: ['Allow saving to your folder', '允許儲存到你的資料夾'],
  folderAllowText: ['Chrome needs your OK again to save into “$1”. Finished videos are waiting.', 'Chrome 需要你再次同意,才能儲存到「$1」。已完成的影片正在等待儲存。'],
  folderAllow: ['Allow', '允許'],
  folderChooseOther: ['Choose another folder', '選擇其他資料夾'],
  waitingAccess: ['Waiting for access to the folder', '等待資料夾存取權限'],
  savedIn: ['in $1', '存於 $1'],
  downloads: ['Downloads', '下載項目'],
  clearFinished: ['Clear finished', '清除已完成'],
  emptyTitle: ['No videos found yet', '尚未找到影片'],
  emptyHint: ['Start playing the video, then look here again. If it was already playing, reload the page.', '請先播放影片再回來查看。若影片早已開始播放,請重新整理頁面。'],
  reading: ['Reading stream…', '正在讀取串流…'],
  protected: ['Copy-protected (DRM), can’t be saved', '受版權保護 (DRM),無法儲存'],
  live: ['Live', '直播'],
  quality: ['Quality', '畫質'],
  defaultQuality: ['Default quality', '預設畫質'],
  audioTrack: ['Audio track', '音軌'],
  format: ['Format', '格式'],
  original: ['Original', '原始檔'],
  download: ['Download', '下載'],
  record: ['Record', '錄製'],
  downloaded: ['Downloaded', '已下載'],
  downloadAgain: ['Download again', '再次下載'],
  downloadingNow: ['Downloading…', '下載中…'],
  recordingNow: ['Recording…', '錄製中…'],
  select: ['Select', '選取'],
  selectNew: ['Select all not downloaded', '全選未下載'],
  downloadCount: ['Download $1', '下載 $1 部'],
  historyNote: ['“Downloaded” marks', '「已下載」標示'],
  forget: ['Clear marks', '清除標示'],
  queued: ['Waiting…', '排隊中…'],
  cancel: ['Cancel', '取消'],
  stopSave: ['Stop and save', '停止並儲存'],
  show: ['Show in folder', '在資料夾中顯示'],
  retry: ['Try again', '重試'],
  starting: ['Starting…', '正在開始…'],
  recording: ['Recording', '錄製中'],
  converting: ['Building file, $1', '正在製作檔案 $1'],
  saving: ['Saving…', '正在儲存…'],
  done: ['Saved', '已儲存'],
  canceled: ['Canceled', '已取消'],
  noteSkipped: ['inserted clips left out', '已略過插播片段'],
  errInterrupted: ['Interrupted. Try again.', '下載中斷,請重試。'],
  errEmpty: ['The stream had no video data.', '串流中沒有影片資料。'],
  errNoAudio: ['This video has no sound to save.', '這部影片沒有可儲存的聲音。'],
  errCodec: ['Chrome can’t convert this video to that format. Try MKV or MP4.', 'Chrome 無法將此影片轉成該格式,請改用 MKV 或 MP4。'],
  errRefused: ['The site refused the request. Reload the page, play the video and try again.', '網站拒絕了要求。請重新整理頁面、播放影片後再試。'],
  errSpace: ['Not enough disk space.', '磁碟空間不足。'],
  errNetwork: ['Connection problem. Try again.', '連線發生問題,請重試。'],
  errOther: ['Something went wrong: $1', '發生錯誤:$1'],
};

for (const [n, lang] of ['en', 'zh_TW'].entries()) {
  const messages = Object.fromEntries(Object.entries(STRINGS).map(([k, v]) => [k, { message: v[n] }]));
  await mkdir(new URL(`_locales/${lang}/`, ext), { recursive: true });
  await writeFile(new URL(`_locales/${lang}/messages.json`, ext), `${JSON.stringify(messages, null, 2)}\n`);
}

// A letter V whose notch catches a play triangle pointing down.
const SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect width="64" height="64" rx="15" fill="#1b1830"/>
  <path d="M11 17 L32 51 L53 17" fill="none" stroke="#f1effa" stroke-width="8" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M24 13 H40 L32 27 Z" fill="#f2b632" stroke="#f2b632" stroke-width="3" stroke-linejoin="round"/>
</svg>`;

await mkdir(new URL('icons/', ext), { recursive: true });
const browser = await puppeteer.launch();
const page = await browser.newPage();
for (const px of [16, 32, 48, 128]) {
  await page.setViewport({ width: px, height: px });
  await page.setContent(`<style>body{margin:0}svg{display:block;width:${px}px;height:${px}px}</style>${SVG}`);
  const png = await page.screenshot({ omitBackground: true });
  await writeFile(new URL(`icons/${px}.png`, ext), png);
}
await browser.close();
console.log('locales and icons written');
