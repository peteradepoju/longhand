// Audio export: one playable file for the whole recording.
//
// A recording is stored as many short standalone files (segments). Joining them does NOT re-encode: the
// compressed audio packets are copied as they are into one new container, so it is fast, loses no quality
// and the result is the same small size. Only one segment is in memory at a time.
import { getRecording, getSegment, listSegmentMeta } from '../core/db.js';
import { extForMime } from '../core/platform.js';
import { fileStem, UserError } from '../core/util.js';
import { clock } from './docmodel.js';

const MEDIABUNNY_URL = '../../vendor/mediabunny/mediabunny.min.mjs';
const FFLATE_URL = '../../vendor/fflate/fflate.js';

/**
 * Collects the output file as a Blob instead of one big ArrayBuffer. Browsers keep large Blobs outside the
 * JavaScript heap (and on disk when they grow), which is what keeps a 20 hour export from exhausting memory.
 * The container writer mostly appends, then goes back to fill in a few header fields (total duration, index
 * position); those small rewrites are kept aside and applied at the end.
 */
class BlobAssembler {
  constructor() { this.blob = new Blob([]); this.pending = []; this.pendingBytes = 0; this.end = 0; this.patches = []; }

  write(data, position) {
    if (position > this.end) {                     // a hole: fill it so positions stay true
      this._append(new Uint8Array(position - this.end));
    }
    if (position === this.end) { this._append(data.slice()); return; }
    const overlap = Math.min(data.length, this.end - position);
    this.patches.push({ position, data: data.slice(0, overlap) });
    if (overlap < data.length) this._append(data.slice(overlap));
  }

  _append(bytes) {
    this.pending.push(bytes);
    this.pendingBytes += bytes.length;
    this.end += bytes.length;
    if (this.pendingBytes >= 4 * 1024 * 1024) this._flush();
  }

  _flush() {
    if (!this.pending.length) return;
    this.blob = new Blob([this.blob, ...this.pending]);
    this.pending = [];
    this.pendingBytes = 0;
  }

  finish(type) {
    this._flush();
    let blob = this.blob;
    // Applied in the order they were written so a later rewrite of the same bytes wins.
    for (const { position, data } of this.patches) {
      blob = new Blob([blob.slice(0, position), data, blob.slice(position + data.length)]);
    }
    return new Blob([blob], { type });
  }
}

/** Joins all segments into one WebM (Opus) or MP4 (AAC) file by copying packets. Throws if it cannot. */
async function remuxSegments(recId, metas, onProgress) {
  const mb = await import(MEDIABUNNY_URL);
  const { Input, ALL_FORMATS, BufferSource, EncodedPacketSink, EncodedAudioPacketSource, Output, WebMOutputFormat, Mp4OutputFormat, StreamTarget } = mb;

  const assembler = new BlobAssembler();
  let output = null, source = null, shape = null, kind = null;
  let offset = 0;             // seconds of audio already written
  let configSent = false;

  for (let i = 0; i < metas.length; i++) {
    const seg = await getSegment(recId, metas[i].idx);
    if (!seg?.data) throw new Error(`segment ${metas[i].idx} has no audio data`);
    const input = new Input({ source: new BufferSource(seg.data), formats: ALL_FORMATS });
    try {
      const track = await input.getPrimaryAudioTrack();
      if (!track) throw new Error(`segment ${metas[i].idx} has no audio track`);
      const thisShape = `${track.codec}/${track.sampleRate}/${track.numberOfChannels}`;

      if (!output) {
        shape = thisShape;
        if (track.codec === 'opus') kind = { ext: 'webm', mime: 'audio/webm', format: new WebMOutputFormat() };
        // fastStart false: audio is written straight through and the index goes at the end, so the writer
        // never has to hold the whole file.
        else if (track.codec === 'aac') kind = { ext: 'm4a', mime: 'audio/mp4', format: new Mp4OutputFormat({ fastStart: false }) };
        else throw new Error(`cannot join ${track.codec} audio`);
        const writable = new WritableStream({ write: (chunk) => assembler.write(chunk.data, chunk.position) });
        output = new Output({ format: kind.format, target: new StreamTarget(writable, { chunked: true, chunkSize: 2 * 1024 * 1024 }) });
        source = new EncodedAudioPacketSource(track.codec);
        output.addAudioTrack(source);
        await output.start();
      } else if (thisShape !== shape) {
        // One track can only hold one kind of audio (this happens if the microphone changed mid-recording).
        throw new Error(`segment ${metas[i].idx} is ${thisShape}, expected ${shape}`);
      }

      const decoderConfig = await track.getDecoderConfig();
      const sink = new EncodedPacketSink(track);
      let first = null, segEnd = offset, lastDuration = 0.02;
      for await (const packet of sink.packets()) {
        // Every segment file starts its own clock near zero. Shift it to follow the audio written so far.
        if (first === null) first = packet.timestamp;
        const timestamp = Math.max(offset, offset + (packet.timestamp - first));
        await source.add(packet.clone({ timestamp }), configSent ? undefined : { decoderConfig });
        configSent = true;
        if (packet.duration > 0) lastDuration = packet.duration;
        segEnd = Math.max(segEnd, timestamp + lastDuration);
      }
      offset = segEnd;
    } finally {
      input.dispose();
    }
    onProgress?.({ phase: 'joining', done: i + 1, total: metas.length, fraction: (i + 1) / metas.length, message: `Joining part ${i + 1} of ${metas.length}` });
  }

  if (!output || !configSent) throw new Error('no audio packets found');
  await output.finalize();
  return { blob: assembler.finish(kind.mime), ext: kind.ext };
}

/** Fallback: every segment as its own file in a zip, stored without compression (audio does not shrink). */
async function zipSegments(recId, metas, onProgress) {
  const { Zip, ZipPassThrough } = await import(FFLATE_URL);
  let blob = new Blob([]);
  let chunks = [];
  let failure = null;
  const zip = new Zip((err, chunk) => { if (err) failure = err; else chunks.push(chunk); });
  const fold = () => { if (chunks.length) { blob = new Blob([blob, ...chunks]); chunks = []; } };

  let added = 0;
  for (let i = 0; i < metas.length; i++) {
    const seg = await getSegment(recId, metas[i].idx);
    if (seg?.data) {
      const label = clock(seg.startWall ?? metas[i].startWall ?? Date.now()).replace(/[^\w]+/g, '-');
      const file = new ZipPassThrough(`part-${String(metas[i].idx + 1).padStart(3, '0')}_${label}.${extForMime(seg.mime)}`);
      const year = new Date(seg.startWall).getFullYear();
      if (year >= 1980 && year <= 2099) file.mtime = seg.startWall;      // zip dates cannot go outside this range
      zip.add(file);
      file.push(new Uint8Array(seg.data), true);
      added++;
    }
    if (failure) throw failure;
    fold();
    onProgress?.({ phase: 'zipping', done: i + 1, total: metas.length, fraction: (i + 1) / metas.length, message: `Packing part ${i + 1} of ${metas.length}` });
  }
  if (!added) throw new Error('no segments had audio');
  zip.end();
  if (failure) throw failure;
  fold();
  return new Blob([blob], { type: 'application/zip' });
}

export async function exportAudio(recId, { onProgress, _test } = {}) {
  const rec = await getRecording(recId);
  if (!rec) throw new UserError('That recording could not be found. It may have been deleted.');
  const metas = await listSegmentMeta(recId);
  if (!metas.length) throw new UserError('This recording has no saved audio yet. If it is still recording, stop it first and try again.');
  const stem = fileStem(rec.title, rec.createdAt);

  if (metas.length === 1) {
    // A part straight from the recorder has no length written in it, so players cannot show how long it is
    // or jump around in it. Rewrapping (no re-encoding) adds that. If it fails, the part itself is still good.
    try {
      const { blob, ext } = await (_test?.remux || remuxSegments)(recId, metas, onProgress);
      return { blob, filename: `${stem}.${ext}` };
    } catch (err) {
      console.warn('[export] could not rewrap the audio, handing over the stored file instead:', err);
    }
    const seg = await getSegment(recId, metas[0].idx);
    if (!seg?.data) throw new UserError('The audio for this recording could not be read from this device.');
    onProgress?.({ phase: 'joining', done: 1, total: 1, fraction: 1, message: 'Audio ready' });
    return { blob: new Blob([seg.data], { type: seg.mime || 'audio/webm' }), filename: `${stem}.${extForMime(seg.mime)}` };
  }

  try {
    const { blob, ext } = await (_test?.remux || remuxSegments)(recId, metas, onProgress);
    return { blob, filename: `${stem}.${ext}` };
  } catch (err) {
    // Not fatal: the parts are still good on their own, so hand them over in a zip instead.
    console.warn('[export] could not join the audio into one file, making a zip instead:', err);
  }

  try {
    const blob = await zipSegments(recId, metas, onProgress);
    return { blob, filename: `${stem}_audio.zip` };
  } catch (err) {
    throw new UserError('The audio could not be exported. Free up some space on this device and try again.', { cause: err });
  }
}
