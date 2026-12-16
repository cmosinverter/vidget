// Downloads one track (a list of segments, possibly still growing) into files on disk.
// Result: [{ handle, duration }], one entry per stretch of continuous timestamps.

const CONCURRENCY = 6;
const RETRIES = 4;

const sleep = (ms, ...signals) => new Promise((resolve) => {
  const signal = AbortSignal.any(signals);
  if (signal.aborted) return resolve();
  const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
  const timer = setTimeout(done, ms);
  signal.addEventListener('abort', done);
});

/** Packed audio segments each start with an ID3 tag, which would corrupt the joined file. */
export function stripId3(bytes) {
  let at = 0;
  while (bytes.length > at + 10 && bytes[at] === 0x49 && bytes[at + 1] === 0x44 && bytes[at + 2] === 0x33) {
    const size = (bytes[at + 6] << 21) | (bytes[at + 7] << 14) | (bytes[at + 8] << 7) | bytes[at + 9];
    at += 10 + size + (bytes[at + 5] & 0x10 ? 10 : 0);
  }
  return at ? bytes.subarray(at) : bytes;
}

export class Downloader {
  bytes = 0;
  fraction = 0;
  recorded = 0;
  live = false;
  #keys = new Map();
  #maps = new Map();
  #parts = [];
  #current = null;

  constructor(options) {
    Object.assign(this, options);
  }

  async run() {
    try {
      let list = await this.load();
      this.live = !!list.live;
      if (!this.live) {
        await this.#fetchAll(list.segments, true);
      } else {
        await this.#record(list);
      }
    } finally {
      await this.#closePart();
    }
    this.signal.throwIfAborted();
    if (!this.#parts.length) throw new Error('empty');
    this.fraction = 1;
    return this.#parts;
  }

  async #record(list) {
    const seen = new Set();
    const id = (s) => `${s.part}/${s.seq}/${s.url}/${s.range ?? ''}`;
    let failures = 0;
    let segments = list.segments.slice(-3); // join near the live edge
    for (const s of list.segments) seen.add(id(s));
    for (;;) {
      await this.#fetchAll(segments, false);
      if (!list.live || this.stopSignal.aborted) return;
      await sleep(Math.max(1, Math.min(list.targetDuration || 4, 10) / 2) * 1000, this.signal, this.stopSignal);
      this.signal.throwIfAborted();
      if (this.stopSignal.aborted) return;
      try {
        list = await this.load();
        failures = 0;
      } catch (e) {
        // When a stream ends its playlist often just disappears. Keep what was recorded.
        if (++failures >= 5) { if (this.#parts.length) return; throw e; }
        segments = [];
        continue;
      }
      segments = list.segments.filter((s) => !seen.has(id(s)));
      for (const s of segments) seen.add(id(s));
    }
  }

  async #fetchAll(segments, countable) {
    if (!segments.length) return;
    await this.prepare([...new Set(segments.flatMap((s) => [s.url, s.map?.url, s.key?.url]).filter(Boolean))]);
    if (countable && segments.length === 1 && !segments[0].key && !segments[0].map) {
      return this.#stream(segments[0]);
    }
    // Fetch several at once but write strictly in order.
    const inFlight = [];
    const total = segments.reduce((t, s) => t + (s.duration || 1), 0);
    let next = 0, done = 0;
    while (next < segments.length || inFlight.length) {
      while (next < segments.length && inFlight.length < CONCURRENCY) {
        const segment = segments[next++];
        const data = this.#fetchSegment(segment);
        data.catch(() => {}); // handled when its turn comes
        inFlight.push({ segment, data });
      }
      const { segment, data } = inFlight.shift();
      let bytes;
      try {
        bytes = await data;
      } catch (e) {
        this.signal.throwIfAborted();
        if (!this.live) throw e;
        continue; // a live segment that expired: skip it, keep recording
      }
      await this.#write(segment, bytes);
      done += segment.duration || 1;
      this.recorded += segment.duration;
      if (countable) this.fraction = done / total;
      this.onProgress();
      if (this.stopSignal.aborted) return;
    }
  }

  async #retry(task) {
    for (let attempt = 0; ; attempt++) {
      this.signal.throwIfAborted();
      try {
        return await task();
      } catch (e) {
        if (attempt >= RETRIES || e.permanent) throw e;
        await sleep(500 * 2 ** attempt, this.signal);
      }
    }
  }

  async #request(url, range) {
    const headers = range ? { Range: `bytes=${range[0]}-${range[1] ?? ''}` } : {};
    const res = await fetch(url, { headers, credentials: 'include', signal: this.signal });
    if (!res.ok) {
      const error = new Error(`HTTP ${res.status}`);
      error.permanent = [401, 403, 404, 410].includes(res.status);
      throw error;
    }
    return res;
  }

  #fetchBytes(url, range) {
    return this.#retry(async () => {
      const res = await this.#request(url, range);
      const data = new Uint8Array(await res.arrayBuffer());
      // Servers that ignore Range send the whole file.
      return range && res.status === 200 ? data.slice(range[0], range[1] + 1) : data;
    });
  }

  #cached(cache, key, make) {
    if (!cache.has(key)) cache.set(key, make());
    return cache.get(key);
  }

  async #fetchSegment({ url, range, key }) {
    const data = await this.#fetchBytes(url, range);
    this.bytes += data.length;
    if (!key) return stripId3(data);
    const cryptoKey = await this.#cached(this.#keys, key.url, async () => crypto.subtle.importKey(
      'raw', await this.#fetchBytes(key.url), 'AES-CBC', false, ['decrypt'],
    ));
    return stripId3(new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv: key.iv }, cryptoKey, data)));
  }

  async #write(segment, bytes) {
    const { map, part } = segment;
    const mapId = map ? `${map.url}|${map.range ?? ''}` : '';
    if (!this.#current || this.#current.part !== part || this.#current.mapId !== mapId) {
      const init = map && await this.#cached(this.#maps, mapId, () => this.#fetchBytes(map.url, map.range));
      await this.#openPart(part, mapId);
      if (init) await this.#current.writer.write(init);
    }
    await this.#current.writer.write(bytes);
    this.#current.entry.duration += segment.duration;
  }

  async #openPart(part, mapId) {
    await this.#closePart();
    const handle = await this.dir.getFileHandle(`${this.prefix}-${this.#parts.length}`, { create: true });
    const entry = { handle, duration: 0 };
    this.#current = { part, mapId, entry, writer: await handle.createWritable() };
    this.#parts.push(entry);
  }

  async #closePart() {
    const { writer } = this.#current ?? {};
    this.#current = null;
    await writer?.close();
  }

  /** A single large file: write as it arrives, and resume where it broke off. */
  async #stream(segment) {
    await this.#openPart(segment.part, '');
    const { writer, entry } = this.#current;
    entry.duration = segment.duration;
    let offset = 0;
    await this.#retry(async () => {
      const res = await this.#request(segment.url, offset ? [offset] : null);
      if (offset && res.status !== 206) {
        offset = 0;
        await writer.truncate(0);
        await writer.seek(0);
      }
      const total = offset + (Number(res.headers.get('content-length')) || 0);
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        await writer.write(value);
        offset += value.length;
        this.bytes = offset;
        this.fraction = total ? Math.min(1, offset / total) : 0;
        this.onProgress();
      }
    });
  }
}
