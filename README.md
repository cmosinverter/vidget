# Vidget

A Chrome extension that finds the videos playing on a page and saves them.

## Install

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and choose the `extension` folder.
3. Play a video, then click the Vidget icon. The badge shows how many were found.

## What it does

- Saves video and audio files, HLS and DASH streams (with quality and audio track choice), and records live streams.
- Saves as MP4, MKV, WebM, MP3 or M4A. Video is copied without quality loss when the format allows it, otherwise re-encoded with Chrome's own codecs.
- Downloads several videos at once: tick them, or use "Select all not downloaded". Three run at a time, the rest wait.
- Marks videos you already downloaded. Only hashes of the addresses are stored, on your computer; clear them in Settings.
- Can save straight into a folder you choose once in Settings, with no save dialog. After Chrome restarts it may ask once to allow that folder again.
- Can ask where to save each file (Settings), starting in the folder you used last.
- Everything runs inside the browser. Nothing is sent to any other server.

It does not save DRM-protected video, and it ignores YouTube.

## Layout

- `extension/background.js`: detection, job list, request headers
- `extension/offscreen.js`: runs the downloads
- `extension/lib/`: manifest parsers, downloader, conversion
- `extension/popup/`: the interface
- `scripts/assets.mjs`: source of the translations and the icon
- `scripts/vendor.mjs`: copies the media libraries into `extension/vendor`

## Develop

    npm install
    npm test               # parsers and helpers
    npm run test:e2e       # real Chrome; needs ffmpeg on PATH
    npm run vendor         # after updating mediabunny

Set `REMOTE=1` to also test against public streams.

Uses [Mediabunny](https://mediabunny.dev) and its MP3 encoder (MPL-2.0; the encoder contains LAME, LGPL).
