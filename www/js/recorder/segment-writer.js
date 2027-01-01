// One SegmentWriter = one MediaRecorder run = one standalone audio file.
// Only the first blob of a MediaRecorder carries the container header, so every segment needs its own run.
// The writer also keeps the segment's clock: how much audio has really been recorded (pauses excluded)
// and the timeline that maps audio time back to wall-clock time.
import { appendChunk, getChunks, deleteChunks, putSegment, getSegment, kvSet, kvDelete } from '../core/db.js';
import { concatBuffers } from '../core/util.js';

/** kv key for the details of a segment that is still being recorded. Crash recovery reads it to rebuild
 *  the timeline of a segment that never got finalized. */
export const liveKey = (recId, idx) => `recorder:live:${recId}:${idx}`;

// A file shorter than this holds nothing a person could use (it happens when recording is cut right after
// a segment starts), so it is dropped instead of stored.
const MIN_SEGMENT_MS = 250;

export class SegmentWriter {
  constructor({ stream, recId, idx, mime, bitrate, delayMs, timesliceMs = 2000, onFail }) {
    Object.assign(this, { stream, recId, idx, mime, bitrate, delayMs, timesliceMs, onFail });
    this.bytes = 0;
    this.timeline = [];
    this.startWall = 0;
    this._accMs = 0;            // audio recorded in finished (un-paused) stretches
    this._runSince = null;      // performance.now() when the current stretch began, null while paused
    this._endWall = 0;          // wall-clock time of the last audio written
    this._seq = 0;
    this._written = 0;          // chunks this writer has saved; fewer in the database means somebody took some
    this._chain = Promise.resolve();   // every database write for this segment goes through this chain, in order
    this._failed = null;        // first problem reported for this segment
    this._writeFailed = false;  // a chunk could not be saved: later chunks are not written
    this._done = null;
  }

  /** Audio kept in this segment so far, in ms. */
  get audioMs() { return this._accMs + (this._runSince === null ? 0 : performance.now() - this._runSince); }
  get paused() { return this._runSince === null; }

  start() {
    const opts = { audioBitsPerSecond: this.bitrate };
    if (this.mime) opts.mimeType = this.mime;
    const mr = this.mr = new MediaRecorder(this.stream, opts);
    mr.ondataavailable = (e) => this._onData(e);
    mr.onerror = (e) => this._fail(e.error || new Error('MediaRecorder error'));
    // Resolves when the recorder is really capturing. Rotation waits for this before stopping the old one.
    this.started = new Promise((resolve) => {
      mr.addEventListener('start', resolve, { once: true });
      setTimeout(resolve, 1000);
    });
    mr.start(this.timesliceMs);
    this.mime = mr.mimeType || this.mime || '';
    // The recorder hears the room delayMs late, so the first audio in this file was spoken delayMs ago.
    this.startWall = Date.now() - this.delayMs;
    this._endWall = this.startWall;
    this.timeline = [{ t: 0, wall: this.startWall }];
    this._runSince = performance.now();
    this.saveLive();
  }

  pause() {
    if (this._done || this._runSince === null) return;
    this._freeze();
    try { if (this.mr.state === 'recording') this.mr.pause(); } catch (err) { this._fail(err); }
    this.saveLive();
  }

  resume() {
    if (this._done || this._runSince !== null) return;
    try { if (this.mr.state === 'paused') this.mr.resume(); } catch (err) { this._fail(err); return; }
    // Audio time jumps ahead in wall-clock terms here: record where, so transcript times stay true.
    this.timeline.push({ t: Math.round(this._accMs) / 1000, wall: Date.now() - this.delayMs });
    this._runSince = performance.now();
    this.saveLive();
  }

  /** The page was frozen (device asleep) for gapMs with no audio captured: take that time back out of the
   *  clock and remember when audio really ended. */
  discount(gapMs, lastWall) {
    if (this._runSince === null) return;
    this._runSince = Math.min(performance.now(), this._runSince + Math.max(0, gapMs));
    this._endWallOverride = lastWall - this.delayMs;
  }

  /** Ask the recorder to hand over what it has now (used when the page is about to go away). */
  flush() {
    try { if (this.mr?.state === 'recording') this.mr.requestData(); } catch {}
  }

  /** Remember the live details of this segment for crash recovery. Best effort. */
  saveLive() {
    if (this._done) return;
    kvSet(liveKey(this.recId, this.idx), {
      startWall: this.startWall, timeline: this.timeline, audioMs: Math.round(this.audioMs),
      mime: this.mime, at: Date.now(),
    }).catch(() => {});
  }

  /**
   * Stop the recorder, wait for its last chunk to be written, then join the chunks into one stored segment.
   * `after` is a promise to wait for first (rotation passes the next recorder's start, so the two overlap
   * for a moment and no audio falls between them). Resolves the segment record without its data, or null
   * when the segment was too short to keep.
   */
  finish({ after } = {}) {
    if (!this._done) this._done = this._finish(after);
    return this._done;
  }

  async _finish(after) {
    if (after) await after;
    this._freeze();
    const mr = this.mr;
    if (mr && mr.state !== 'inactive') {
      await new Promise((resolve) => {
        mr.addEventListener('stop', resolve, { once: true });
        setTimeout(resolve, 4000);   // never let a stuck recorder hang stop()
        try { mr.stop(); } catch { resolve(); }
      });
    }
    await this._chain;   // the final dataavailable fired before 'stop'; its write is the tail of the chain
    const audioMs = Math.round(this._accMs);
    const chunks = await getChunks(this.recId, this.idx);
    const taken = chunks.length < this._written;   // somebody else removed chunks this writer had saved
    if (!taken && (!chunks.length || audioMs < MIN_SEGMENT_MS)) {
      await deleteChunks(this.recId, this.idx);
      await kvDelete(liveKey(this.recId, this.idx)).catch(() => {});
      return null;
    }
    let data = concatBuffers(chunks);
    if (taken) {
      // The first chunks are gone: another window stored them as a segment of this number (crash recovery that
      // took a frozen page for a dead one). What is left has no file header and cannot be played by itself,
      // and storing it would replace the playable part. Joined to that part it is the whole file again.
      const head = await getSegment(this.recId, this.idx).catch(() => null);
      if (!head?.data) {
        await deleteChunks(this.recId, this.idx);
        await kvDelete(liveKey(this.recId, this.idx)).catch(() => {});
        throw Object.assign(new Error('the start of this segment is missing'), { code: 'head-missing' });
      }
      data = concatBuffers([head.data, data]);
    }
    const seg = {
      recId: this.recId, idx: this.idx,
      startWall: this.startWall, endWall: Math.max(this.startWall, Math.round(this._endWall)),
      audioMs, bytes: data.byteLength, mime: this.mime,
      timeline: this.timeline,
      truncated: this._writeFailed,   // a chunk could not be saved, so the file stops early
      data,
    };
    await putSegment(seg);
    await kvDelete(liveKey(this.recId, this.idx)).catch(() => {});
    const { data: _omit, ...meta } = seg;
    return meta;
  }

  _freeze() {
    if (this._runSince === null) return;
    this._accMs += performance.now() - this._runSince;
    this._runSince = null;
    this._endWall = this._endWallOverride ?? (Date.now() - this.delayMs);
  }

  _onData(e) {
    const blob = e.data;
    if (!blob || !blob.size) return;
    const seq = this._seq++;   // numbered in arrival order, before any await, so order is strict
    this.bytes += blob.size;
    this._chain = this._chain.then(async () => {
      if (this._writeFailed) return;   // a hole in the middle would corrupt the file; keep the good prefix only
      try {
        await appendChunk(this.recId, this.idx, seq, await blob.arrayBuffer());
        this._written++;
      } catch (err) {
        this._writeFailed = true;
        this._fail(err);
      }
    });
  }

  _fail(err) {
    if (this._failed) return;
    this._failed = err || new Error('recording failed');
    this.onFail?.(this._failed, this);
  }
}
