// Joins downloaded tracks into one playable file. Copies the encoded video and audio
// as they are whenever the target format allows it, and re-encodes only when it doesn't.
import {
  ALL_FORMATS, BlobSource, Conversion, EncodedAudioPacketSource, EncodedPacketSink, EncodedVideoPacketSource,
  Input, MkvOutputFormat, Mp3OutputFormat, Mp4OutputFormat, Output, StreamTarget, WebMOutputFormat, canEncodeAudio,
} from '../vendor/mediabunny.mjs';
import { registerMp3Encoder } from '../vendor/mp3-encoder.mjs';

// The default is a worker from a blob: URL, which extension pages don't allow.
globalThis[Symbol.for('mediabunny:workerUrl')] = new URL('../vendor/mediabunny.worker.js', import.meta.url).href;
globalThis[Symbol.for('@mediabunny/mp3-encoder:workerUrl')] = new URL('../vendor/mp3-encoder.worker.js', import.meta.url).href;

const FORMATS = {
  mp4: () => new Mp4OutputFormat({ fastStart: false }),
  mkv: () => new MkvOutputFormat(),
  webm: () => new WebMOutputFormat(),
  mp3: () => new Mp3OutputFormat(),
  m4a: () => new Mp4OutputFormat({ fastStart: false }),
};
// Allowed inside MP4 on paper, but most players can't open the result.
const RECODE = { mp4: { vp8: 'avc', vorbis: 'aac' }, m4a: { vorbis: 'aac', opus: 'aac' } };
const AUDIO_FORMATS = new Set(['mp3', 'm4a']);

const openInput = async (handle) => new Input({ source: new BlobSource(await handle.getFile()), formats: ALL_FORMATS });

async function createOutput(dir, name, format) {
  const handle = await dir.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  return { handle, output: new Output({ format, target: new StreamTarget(writable, { chunked: true }) }) };
}

/** Tracks whose own clock starts at zero: raw AAC and MP3 carry no timestamps. */
const isRawAudio = async (input) => /adts|mp3/i.test((await input.getFormat()).name);

export async function convert({ tracks, dir, format, audioOnly, signal, onProgress }) {
  if (!FORMATS[format]) throw new Error(`Unknown format ${format}`);
  const wantsVideo = !AUDIO_FORMATS.has(format) && !audioOnly;
  let note = null;
  const inputs = [];
  let output;
  const conversions = [];
  const cancel = () => conversions.forEach((c) => c.cancel().catch(() => {}));

  try {
    for (const [n, parts] of tracks.entries()) {
      if (parts.length > 1) {
        const joined = await stitch(parts, dir, `joined-${n}`, signal);
        if (joined.skipped) note = 'skipped';
        inputs.push(await openInput(joined.handle));
      } else {
        inputs.push(await openInput(parts[0].handle));
      }
    }
    if (format === 'mp3' && !(await canEncodeAudio('mp3'))) registerMp3Encoder();

    const ext = audioOnly && format === 'mp4' ? 'm4a' : format;
    const created = await createOutput(dir, `output.${ext}`, FORMATS[format]());
    output = created.output;

    // Separate audio and video share one clock, so both are shifted by the same amount.
    const starts = await Promise.all(inputs.map((i) => i.getFirstTimestamp()));
    const raw = await Promise.all(inputs.map(isRawAudio));
    const shared = Math.min(...starts.filter((_, i) => !raw[i]));

    const recode = RECODE[format] ?? {};
    const hasSeparateAudio = inputs.length > 1;
    for (const [i, input] of inputs.entries()) {
      const isVideoInput = !hasSeparateAudio || i === 0;
      const conversion = await Conversion.init({
        input, output, composable: true, showWarnings: false, tracks: 'primary',
        trim: { start: raw[i] || !Number.isFinite(shared) ? starts[i] : shared },
        copy: { shiftTolerance: Infinity },
        video: async (track) => ({
          discard: !wantsVideo || !isVideoInput,
          ...(recode[await track.getCodec()] && { codec: recode[await track.getCodec()] }),
        }),
        audio: async (track) => ({
          discard: hasSeparateAudio && i === 0,
          ...(recode[await track.getCodec()] && { codec: recode[await track.getCodec()] }),
        }),
      });
      conversions.push(conversion);
    }

    const used = conversions.flatMap((c) => c.utilizedTracks);
    const lost = conversions.flatMap((c) => c.discardedTracks)
      .filter((t) => t.reason !== 'discarded_by_user' && (wantsVideo || t.track.type === 'audio'));
    if (lost.length) throw new Error(`codec: ${lost[0].track.type}`);
    if (!used.length) throw new Error(wantsVideo ? 'empty' : 'noaudio');

    const progress = conversions.map(() => 0);
    conversions.forEach((c, i) => {
      c.onProgress = (p) => {
        progress[i] = p;
        onProgress(progress.reduce((a, b) => a + b, 0) / progress.length);
      };
    });
    signal.addEventListener('abort', cancel);
    signal.throwIfAborted();
    await output.start();
    await Promise.all(conversions.map((c) => c.execute()));
    await output.finalize();
    return { file: await created.handle.getFile(), ext, note };
  } catch (e) {
    cancel();
    await output?.cancel().catch(() => {});
    throw e;
  } finally {
    signal.removeEventListener('abort', cancel);
    inputs.forEach((i) => i.dispose());
  }
}

/**
 * Joins parts whose timestamps restart (ad breaks, encoder restarts) into one file with a
 * continuous clock. A part in a different size or codec, typically an inserted ad, can't
 * share a track with the rest and is left out.
 */
async function stitch(parts, dir, name, signal) {
  const opened = [];
  const { handle, output } = await createOutput(dir, name, new MkvOutputFormat());
  try {
    for (const part of parts) {
      const input = await openInput(part.handle);
      const video = await input.getPrimaryVideoTrack();
      const audio = await input.getPrimaryAudioTrack();
      const signature = JSON.stringify([
        video && [await video.getCodec(), await video.getCodedWidth(), await video.getCodedHeight()],
        audio && [await audio.getCodec(), await audio.getSampleRate(), await audio.getNumberOfChannels()],
      ]);
      opened.push({ input, video, audio, signature, duration: part.duration });
    }
    const weight = {};
    for (const p of opened) weight[p.signature] = (weight[p.signature] ?? 0) + p.duration;
    const main = Object.keys(weight).sort((a, b) => weight[b] - weight[a])[0];
    const used = opened.filter((p) => p.signature === main);

    const sources = [];
    for (const type of ['video', 'audio']) {
      const track = used[0][type];
      if (!track) continue;
      const codec = await track.getCodec();
      if (!codec) throw new Error(`codec: ${type}`);
      const source = type === 'video' ? new EncodedVideoPacketSource(codec) : new EncodedAudioPacketSource(codec);
      if (type === 'video') output.addVideoTrack(source); else output.addAudioTrack(source);
      sources.push({ type, source });
    }
    await output.start();

    let offset = 0;
    let latest = 0;
    for (const part of used) {
      const start = await part.input.getFirstTimestamp();
      const length = part.duration || (await part.input.computeDuration()) - start;
      // Both tracks advance together, otherwise the writer would have to buffer one of them.
      await Promise.all(sources.map(async ({ type, source }) => {
        const decoderConfig = await part[type].getDecoderConfig();
        for await (const packet of new EncodedPacketSink(part[type]).packets()) {
          signal.throwIfAborted();
          const timestamp = packet.timestamp - start + offset;
          latest = Math.max(latest, timestamp);
          await source.add(packet.clone({ timestamp }), { decoderConfig });
        }
        if (part === used.at(-1)) source.close();
      }));
      // Audio often runs a few milliseconds past the stated length; the next part must start after it.
      offset = Math.max(offset + length, latest + 0.001);
    }
    await output.finalize();
    return { handle, skipped: used.length < opened.length };
  } catch (e) {
    await output.cancel().catch(() => {});
    throw e;
  } finally {
    opened.forEach((p) => p.input.dispose());
  }
}
