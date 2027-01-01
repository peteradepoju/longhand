// Browser recorder: long recordings as a chain of small standalone segments, with optional silence skipping.
//
// Who does what:
//   audio-graph.js     microphone, delay line, voice activity detection
//   segment-writer.js  one MediaRecorder run per segment, chunk writes, the segment's clock and timeline
//   watchdog.js        notices a lost microphone, a suspended audio engine or a sleeping device
//   recovery.js        turns leftovers of a crashed session into segments
// This file is the state machine that ties them together.
import { Emitter, bus } from '../core/events.js';
import { sleep, UserError } from '../core/util.js';
import { supports } from '../core/platform.js';
import { getSetting } from '../core/settings.js';
import { putRecording, getRecording, patchRecording, deleteRecording, requestPersist } from '../core/db.js';
import { AudioGraph, openMicrophone } from './audio-graph.js';
import { SegmentWriter } from './segment-writer.js';
import { ScreenAwake, holdWebLock, recLockName } from './keep-alive.js';
import { Watchdog } from './watchdog.js';
import { recoverCrashed } from './recovery.js';
import { newRecording } from './new-recording.js';

const HEARTBEAT_MS = 10_000;
const TICK_MS = 1000;

const asUserError = (err, fallback) => (err instanceof UserError ? err : new UserError(fallback, { cause: err }));

/**
 * Test hook for runs that go through the real screens, where nothing can pass `_test` to start()
 * (tests/e2e.spec.mjs). Read only when the key exists; the app never writes it.
 *   localStorage['longhand:test'] = '{"segmentSeconds":15}'
 */
function storedTestTimings() {
  try {
    const raw = globalThis.localStorage?.getItem('longhand:test');
    const parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { return {}; }
}

export class WebRecorder extends Emitter {
  constructor() {
    super();
    this.state = 'idle';
    this.current = null;
    this._screen = new ScreenAwake();
    this._watchdog = new Watchdog(this);
    this._reset();
    // Installing the app is the moment the browser becomes willing to protect its storage.
    globalThis.addEventListener?.('appinstalled', () => this._askToPersist());
  }

  _reset() {
    this._graph = null; this._stream = null; this._lock = null; this._recLock = null;
    this._pausedAtInterrupt = false;   // Pause had been pressed when recording was interrupted
    this._deleted = false;             // the recording was deleted in another window while it was being written
    this._writer = null;            // the segment being recorded, or null between segments
    this._live = new Set();         // writers not stored yet (the current one plus any being finalized)
    this._pending = new Set();      // promises of segments being finalized
    this._nextIdx = 0;
    this._doneAudioMs = 0; this._doneBytes = 0; this._segCount = 0;
    this._silent = false;           // true while the recorder is held back because nobody is speaking
    this._closing = false;          // stop() in progress: the VAD must not touch the writer any more
    this._holdUntil = 0;
    this._recovering = null; this._stopping = null;
    clearTimeout(this._applyTimer); clearInterval(this._timer);
    this._applyTimer = null; this._timer = null;
  }

  // ------------------------------------------------------------------ start

  /** _test is for the spec only: { segmentSeconds, silenceSeconds, rotateGraceSeconds, frozenSeconds,
   *  forceVadFallback } shorten the timings so a test does not have to record for minutes. */
  async start({ title = '', kind = 'other', mode = 'session', _test = {} } = {}) {
    if (this.state !== 'idle' || this._starting) {
      throw new UserError('A recording is already running. Stop it before you start a new one.');
    }
    if (!supports.mediaRecorder()) {
      throw new UserError('This browser cannot record audio. Open Longhand in a current version of Chrome, Edge or Safari.');
    }
    this._starting = true;
    _test = { ...storedTestTimings(), ..._test };
    let lock = null, recLock = null, stream = null, graph = null, recId = null;
    try {
      lock = await holdWebLock();
      if (!lock.held) throw new UserError('Longhand is already recording in another tab or window. Stop that recording first.');
      stream = await openMicrophone();
      graph = this._newGraph();
      await graph.open(stream, { forceFallback: !!_test.forceVadFallback });

      const rec = newRecording({ title, kind, mode });
      const now = rec.createdAt;
      // Taken before the recording exists in the database, so no other window can ever see it unguarded.
      recLock = await holdWebLock(recLockName(rec.id));
      await putRecording(rec);
      recId = rec.id;

      this._reset();
      this._graph = graph; this._stream = stream; this._lock = lock; this._recLock = recLock;
      this.current = rec;
      this._delayMs = graph.delayMs;
      this._segmentMs = (_test.segmentSeconds ?? (Number(getSetting('segmentMinutes')) || 5) * 60) * 1000;
      this._silenceMs = (_test.silenceSeconds ?? 3) * 1000;        // shorter pauses are part of natural speech
      this._rotateGraceMs = (_test.rotateGraceSeconds ?? 30) * 1000;
      this._watchdog.frozenMs = _test.frozenSeconds ? _test.frozenSeconds * 1000 : null;
      const perf = performance.now();
      this._speaking = false; this._lastSpeechPerf = perf;
      this._quietFrom = perf; this._quietTo = Infinity;
      this._lastVadPerf = perf; this._lastPumpPerf = perf; this._lastPumpWall = now;
      this._lastTick = perf; this._lastBeat = perf;

      this._openWriter();
      this.current.mime = this._writer.mime || rec.mime;
      this._setState('recording');
      this._watchdog.install(stream);
      this._timer = setInterval(() => this._onTimer(), TICK_MS);
      if (getSetting('keepScreenOn')) this._screen.acquire();
      this._askToPersist();
      bus.emit('recordings-changed', { id: rec.id });
      return rec.id;
    } catch (err) {
      // Undo everything so the next attempt starts clean.
      this._watchdog.uninstall();
      const writer = this._writer;
      if (writer) await writer.finish().catch(() => {});
      this._reset();
      this.current = null;
      this.state = 'idle';
      if (graph) await graph.close();
      stream?.getTracks().forEach((t) => t.stop());
      lock?.release();
      recLock?.release();
      if (recId) await deleteRecording(recId).catch(() => {});
      throw asUserError(err, 'Recording could not start. Check that a microphone is connected, then try again.');
    } finally {
      this._starting = false;
    }
  }

  _newGraph() {
    return new AudioGraph({ onVad: (f) => this._onVad(f), onState: (s) => this._watchdog.onContextState(s) });
  }

  /**
   * Ask the browser not to evict our audio when the disk gets tight. Asked at every start until it agrees:
   * Chromium decides from how much the site is used and whether it is installed, so the first recording on a
   * first visit is when it is most likely to say no. It shows no prompt, so asking again costs nothing.
   */
  async _askToPersist() {
    try {
      if (await navigator.storage?.persisted?.()) return;
      await requestPersist();
    } catch {}
  }

  // ------------------------------------------------------------------ pause, resume, stop

  pause() {
    if (this.state !== 'recording') return;
    this._setState('paused');
    // The recorder hears the room 0.6 s late. Let it catch up to the moment Pause was pressed first.
    this._scheduleApply();
  }

  resume() {
    if (this.state === 'interrupted') {
      return this._recover().catch((err) => {
        this.emit('error', { error: asUserError(err, 'Recording could not be resumed. Check the microphone, then try again.') });
      });
    }
    if (this.state !== 'paused') return undefined;
    this._silent = false;
    this._lastSpeechPerf = performance.now();
    // For the same reason, wait before recording again so the last 0.6 s spoken during the pause stays out.
    this._holdUntil = performance.now() + this._delayMs;
    this._setState('recording');
    this._scheduleApply();
    return undefined;
  }

  _scheduleApply() {
    clearTimeout(this._applyTimer);
    this._applyTimer = setTimeout(() => this._applyWriter(), this._delayMs + 5);
  }

  stop() {
    if (this.state === 'idle') return Promise.resolve(null);
    if (!this._stopping) this._stopping = this._stop();
    return this._stopping;
  }

  async _stop() {
    const rec = this.current;
    const endedAt = Date.now();
    this._closing = true;
    clearTimeout(this._applyTimer);
    if (this._recovering) await this._recovering.catch(() => {});
    // Whatever was said just before Stop is still inside the delay line. Let it reach the recorder.
    if (this._writer && !this._writer.paused && this._graph?.running) await sleep(this._delayMs);
    if (this._writer) this._closeWriter();
    await Promise.allSettled([...this._pending]);

    clearInterval(this._timer);
    this._watchdog.uninstall();
    this._screen.release();
    const graph = this._graph, stream = this._stream, lock = this._lock, recLock = this._recLock;
    if (graph) await graph.close();
    stream?.getTracks().forEach((t) => t.stop());

    const patch = {
      status: 'done', endedAt, heartbeatAt: Date.now(), elapsedMs: endedAt - rec.createdAt,
      audioMs: Math.round(this._doneAudioMs), bytes: this._doneBytes, segmentCount: this._segCount,
      gaps: rec.gaps, mime: rec.mime,
    };
    let finished = null, gone = this._deleted;
    if (!gone) {
      try {
        finished = await patchRecording(rec.id, patch);
        gone = finished === null;   // no record to update: it was deleted in another window
      } catch (err) {
        console.error('[recorder] could not save the finished recording', err);
      }
    }
    if (gone) {
      // Take away what this window wrote after the delete, so no audio is left behind that the Library can
      // neither show nor remove.
      if (!this._deleted) this._sayDeleted();
      await deleteRecording(rec.id).catch((err) => console.warn('[recorder] could not clean up a deleted recording', err));
    } else {
      finished = finished || { ...rec, ...patch };
    }

    lock?.release(); recLock?.release();
    this._reset();
    this.current = null;
    this._setState('idle');
    bus.emit('recordings-changed', { id: rec.id });
    return finished;
  }

  recoverInterrupted() {
    return recoverCrashed({ skipId: this.current?.id ?? null, holdsLock: this.state !== 'idle' });
  }

  // ------------------------------------------------------------------ voice activity, silence skipping, rotation

  /** Called about 10 times a second with the live (undelayed) microphone level. */
  _onVad({ rms, speaking }) {
    if (this.state === 'idle') return;
    const now = performance.now();
    this._lastVadPerf = now;
    // The fallback meter runs on timers, which crawl in a hidden tab: too coarse to catch a speech onset
    // inside the delay line, so nothing is skipped while hidden in that mode.
    if (this._graph?.fallback && document.hidden) speaking = true;
    this.emit('level', { rms: Math.min(1, rms || 0), speaking: !!speaking });

    if (speaking !== this._speaking) {
      this._speaking = speaking;
      if (speaking) this._quietTo = now; else { this._quietFrom = now; this._quietTo = Infinity; }
    }
    if (speaking) this._lastSpeechPerf = now;

    if (this.state === 'recording' && !this._closing) {
      if (this.current.skipSilence) {
        if (speaking && this._silent) { this._silent = false; this._applyWriter(); }
        else if (!speaking && !this._silent && now - this._lastSpeechPerf >= this._silenceMs) { this._silent = true; this._applyWriter(); }
      }
      this._maybeRotate(now);
    }
    this._pump(now);
  }

  /** Make the writer match what we want right now: running only while recording and somebody is speaking. */
  _applyWriter() {
    if (this._closing || this.state === 'idle' || this.state === 'interrupted') return;
    const want = this.state === 'recording' && !this._silent;
    const w = this._writer;
    if (want) {
      if (performance.now() < this._holdUntil) return;   // resume() has a timer that calls back here
      if (!w) this._openWriterSafely(); else if (w.paused) w.resume();
    } else if (w && !w.paused) {
      // A long enough segment is closed at this quiet moment instead of being paused: the next one starts
      // with the next words, and the finished file is safe in storage while the room is silent.
      if (this._silent && this.state === 'recording' && w.audioMs >= this._segmentMs) this._closeWriter();
      else w.pause();
    }
  }

  _maybeRotate(now) {
    const w = this._writer;
    if (!w || w.paused || w.audioMs < this._segmentMs || now < (this._rotateBlockedUntil || 0)) return;
    // The recorder is writing what was said delayMs ago. Cut when that moment falls inside a pause between
    // words (the flags lag real speech: 300 ms hangover at the end, a few frames at the start).
    const cut = now - this._delayMs;
    const inPause = cut >= this._quietFrom - 150 && cut <= this._quietTo - 80;
    if (!inPause && w.audioMs < this._segmentMs + this._rotateGraceMs) return;
    let next;
    try {
      next = this._createWriter();
      next.start();
    } catch (err) {
      // Keep writing to the current file and try again in a while.
      if (next) { this._live.delete(next); this._nextIdx--; }
      this._rotateBlockedUntil = now + 5000;
      console.warn('[recorder] could not start the next segment yet', err);
      return;
    }
    // New recorder first, old one stopped only once the new one is capturing: nothing falls between them.
    this._writer = next;
    this._trackFinish(w, w.finish({ after: next.started }));
  }

  // ------------------------------------------------------------------ segment writers

  _createWriter() {
    const rec = this.current;
    const w = new SegmentWriter({
      stream: this._graph.recordStream, recId: rec.id, idx: this._nextIdx++, mime: rec.mime, bitrate: rec.bitrate,
      delayMs: this._delayMs, onFail: (err, writer) => this._onWriterFail(err, writer),
    });
    this._live.add(w);
    return w;
  }

  _openWriter() {
    const w = this._createWriter();
    try { w.start(); } catch (err) { this._live.delete(w); this._nextIdx--; throw err; }
    this._writer = w;
  }

  _openWriterSafely() {
    try { this._openWriter(); } catch (err) {
      console.error('[recorder] could not start a segment', err);
      this.emit('error', { error: asUserError(err, 'Recording hit a problem and stopped. Press Resume to continue.') });
      this._interrupt('Recording hit a problem and stopped.', { retry: false });
    }
  }

  _closeWriter() {
    const w = this._writer;
    this._writer = null;
    return this._trackFinish(w, w.finish());
  }

  _trackFinish(writer, promise) {
    const done = promise.then((meta) => {
      this._live.delete(writer);
      if (meta) {
        this._doneAudioMs += meta.audioMs; this._doneBytes += meta.bytes; this._segCount++;
        this.emit('segment', { recId: meta.recId, idx: meta.idx });
        if (!this._closing) this._heartbeat();
      } else if (writer.idx === this._nextIdx - 1) {
        this._nextIdx--;   // nothing was stored and no newer segment exists: reuse the number, keep idx gap-free
      }
      return meta;
    }, async (err) => {
      this._live.delete(writer);
      console.error('[recorder] could not store a segment', err);
      if (err?.code === 'head-missing') {
        // Another window removed what this segment had written. Usually that is the whole recording being deleted.
        const still = await getRecording(writer.recId).catch(() => true);
        if (!still) { this._onDeleted(); return null; }
        this.emit('error', { error: new UserError('A few minutes of this recording could not be saved because another Longhand window changed it. Keep Longhand open in one window while you record.', { cause: err }) });
        return null;
      }
      // The chunks stay in the database; recoverInterrupted() rebuilds the segment at the next app start.
      this.emit('error', { error: new UserError('Part of this recording could not be saved. This device may be out of storage space. Free up some space, then reopen Longhand to recover it.', { cause: err }) });
      return null;
    }).finally(() => this._pending.delete(done));
    this._pending.add(done);
    return done;
  }

  _onWriterFail(err, writer) {
    console.error('[recorder] segment writer failed', err);
    if (writer !== this._writer || this._closing) return;
    const full = err?.name === 'QuotaExceededError';
    const message = full
      ? 'This device is out of storage space, so recording stopped. Free up some space, then press Resume.'
      : 'Recording hit a problem and stopped. Press Resume to continue.';
    this.emit('error', { error: new UserError(message, { cause: err }) });
    // Not retried automatically: the same failure would come straight back and chop the recording into slivers.
    this._interrupt(full ? 'This device ran out of storage space.' : 'Recording hit a problem and stopped.', { retry: false });
  }

  // ------------------------------------------------------------------ interruption and return

  /** Recording cannot continue for now: store what we have, note the gap, tell the UI. */
  _interrupt(reason, { at = Date.now(), retry = true } = {}) {
    if ((this.state !== 'recording' && this.state !== 'paused') || this._closing) return;
    clearTimeout(this._applyTimer);
    // Pause is the person's decision (a private conversation, a break). Coming back from an interruption
    // must not undo it, so remember it here and return to it in _doRecover().
    this._pausedAtInterrupt = this.state === 'paused';
    this._watchdog.onInterrupted(retry);
    this.state = 'interrupted';
    if (this._writer) this._closeWriter();
    const gaps = [...this.current.gaps, { at, reason, resumedAt: null }];
    this._save({ status: 'interrupted', gaps });
    this.emit('state', { state: this.state });
    this.emit('interrupted', { reason });
    bus.emit('recordings-changed', { id: this.current.id });
  }

  /** Get the microphone and audio engine going again, then continue in a new segment. */
  _recover() {
    if (this.state !== 'interrupted' || this._closing) return Promise.resolve();
    if (!this._recovering) this._recovering = this._doRecover().finally(() => { this._recovering = null; });
    return this._recovering;
  }

  async _doRecover() {
    await Promise.allSettled([...this._pending]);   // the cut-off segment first, so numbering stays in order
    await this._watchdog.restoreInput();
    if (this.state !== 'interrupted' || this._closing) return;
    const perf = performance.now();
    this._silent = false; this._holdUntil = 0;
    this._speaking = false; this._lastSpeechPerf = perf; this._quietFrom = perf; this._quietTo = Infinity;
    this._lastVadPerf = perf; this._lastPumpPerf = perf; this._lastPumpWall = Date.now();
    const backToPaused = this._pausedAtInterrupt;
    this._pausedAtInterrupt = false;
    this.state = backToPaused ? 'paused' : 'recording';
    if (!backToPaused) {
      try {
        this._openWriter();
      } catch (err) {
        this.state = 'interrupted';
        throw err;
      }
    }   // when paused, resume() opens the next segment
    const gaps = this.current.gaps.map((g, i, all) => (i === all.length - 1 && g.resumedAt === null ? { ...g, resumedAt: Date.now() } : g));
    this._save({ status: 'recording', gaps });
    if (getSetting('keepScreenOn')) this._screen.acquire();
    this.emit('state', { state: this.state });
    this.emit('resumed', {});
    bus.emit('recordings-changed', { id: this.current.id });
  }

  // ------------------------------------------------------------------ clock, tick, heartbeat

  _totals() {
    let audioMs = this._doneAudioMs, bytes = this._doneBytes;
    for (const w of this._live) { audioMs += w.audioMs; bytes += w.bytes; }
    return { elapsedMs: Date.now() - this.current.createdAt, audioMs: Math.round(audioMs), bytes };
  }

  _onTimer() {
    this._pump(performance.now());
    this._watchdog.check();
    this._watchdog.retryTick();
  }

  /** Runs from the VAD messages (not slowed down in background tabs) and from a 1 s timer as a backup. */
  _pump(now) {
    if (this.state === 'idle' || this._closing) return;
    const wall = Date.now();
    const wallGap = wall - this._lastPumpWall, perfGap = now - this._lastPumpPerf, lastWall = this._lastPumpWall;
    this._lastPumpWall = wall; this._lastPumpPerf = now;
    if (this._watchdog.wasFrozen(wallGap)) { this._onFreeze(perfGap, lastWall); return; }
    if (now - this._lastTick >= TICK_MS - 50) {
      this._lastTick = now;
      const totals = this._totals();
      Object.assign(this.current, totals);
      this.emit('tick', totals);
    }
    if (now - this._lastBeat >= HEARTBEAT_MS) this._heartbeat();
  }

  /** Save progress so a crash can be detected and the library shows honest numbers. */
  _heartbeat() {
    if (!this.current) return;
    this._lastBeat = performance.now();
    this._writer?.saveLive();
    this._save({ ...this._totals(), heartbeatAt: Date.now(), segmentCount: this._segCount });
  }

  /** Nothing ran for a while (laptop lid closed, page frozen). Audio from that time does not exist. */
  _onFreeze(perfGap, lastWall) {
    if (this.state !== 'recording' && this.state !== 'paused') return;
    this._writer?.discount(perfGap, lastWall);
    this._lastVadPerf = performance.now();
    this._interrupt('The device went to sleep or the browser paused this page.', { at: lastWall });
    this._watchdog.autoRecover(true);
  }

  _save(patch) {
    const rec = this.current;
    Object.assign(rec, patch);
    patchRecording(rec.id, patch).then((saved) => {
      // null means the record is gone: it was deleted in another window.
      if (saved === null && this.current === rec) this._onDeleted();
    }, (err) => console.warn('[recorder] could not save progress', err));
  }

  /** The recording was deleted elsewhere while this window was writing it. Stop, and say why. */
  _onDeleted() {
    if (this._deleted || !this.current) return;
    this._sayDeleted();
    this.stop().catch((err) => console.warn('[recorder] could not stop a deleted recording', err));
  }

  _sayDeleted() {
    this._deleted = true;
    this.emit('error', { error: new UserError('This recording was deleted in another Longhand window, so recording has stopped. Nothing from it was kept.', { code: 'deleted' }) });
  }

  _setState(state) {
    if (this.state === state) return;
    this.state = state;
    this.emit('state', { state });
  }
}
