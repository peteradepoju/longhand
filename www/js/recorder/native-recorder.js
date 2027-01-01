// Recorder for the iPhone and Android apps. Same interface as the web recorder (see CONTRACT.md), but the audio
// is recorded by native code (the RecorderBridge Capacitor plugin), so it keeps going with the screen locked.
//
// Division of work:
//   native  records AAC files a few minutes long into the app's private folder and keeps a list of the finished
//           ones. It does not know about recordings, titles or transcripts.
//   here    creates the Recording, copies each finished file into IndexedDB as a Segment (one file in memory at
//           a time), then tells native to delete the file.
//
// The native recorder can outlive this page: iOS may throw the web view away to save memory while recording
// continues, and the whole app can be killed. So the list of finished files (listSegments) is the source of
// truth, events are only a shortcut, and recoverInterrupted() picks up whatever a previous page left behind.
//
// No imports from @capacitor packages: the native bridge puts everything needed on globalThis.Capacitor, and the
// web build has no bundler to resolve bare imports.
import { Emitter, bus } from '../core/events.js';
import { newId, formatClock, UserError } from '../core/util.js';
import { getSetting } from '../core/settings.js';
import {
  putRecording, getRecording, listRecordings, patchRecording, deleteRecording, putSegment, listSegmentMeta,
  kvGet, kvSet, kvDelete, requestPersist,
} from '../core/db.js';

const ACTIVE_KEY = 'native:activeRec';   // id of the recording the native recorder is (or was last) writing for
const MIME = 'audio/aac';
const KIND_LABEL = { meeting: 'Meeting', sermon: 'Sermon', other: 'Recording' };
const TICK_MS = 1000;
const HEARTBEAT_MS = 10_000;
const SWEEP_MS = 30_000;
const SPEAKING_RMS = 0.015;              // above a quiet room, below speech across a table
const MAX_FETCH_TRIES = 3;
const CRASH_REASON = 'Longhand was closed or the phone restarted while recording. Everything up to this point was saved.';
const MISSED_REASON = 'Recording was interrupted while Longhand was in the background.';
// Errors the native side words for the person; anything else gets a general message instead.
const NATIVE_CODES = new Set(['PERMISSION_DENIED', 'MIC_BUSY', 'START_BLOCKED', 'STORAGE', 'RECORDER_FAILED', 'ALREADY_RECORDING', 'NOT_RECORDING']);

function capacitor() {
  return globalThis.Capacitor || null;
}

function bridge() {
  const plugin = capacitor()?.Plugins?.RecorderBridge;
  if (!plugin || typeof plugin.start !== 'function') {
    throw new UserError('This copy of Longhand cannot record in the background. Update the app, then try again.');
  }
  return plugin;
}

function toUserError(err, fallback) {
  if (err instanceof UserError) return err;
  if (err && NATIVE_CODES.has(err.code) && err.message) return new UserError(err.message, { cause: err, code: err.code });
  return new UserError(fallback, { cause: err });
}

/**
 * The quality setting is tuned for Opus in the browser (8, 12 or 24 kbps). The phones record AAC, which needs
 * more bits for the same clarity, so the two smaller settings both map to 16 kbps (about 7 MB per hour) and
 * Clearer stays at 24 kbps (about 11 MB per hour).
 */
function nativeBitrate() {
  const wanted = Number(getSetting('bitrate')) || 12000;
  return Math.min(32000, Math.max(16000, wanted));
}

/** Same rule as the browser: the setting decides, and 'allday' only applies to an all-day recording. */
function wantsSkipSilence(mode) {
  const setting = getSetting('skipSilence');
  return setting === 'always' || (setting === 'allday' && mode === 'allday');
}

function blankRecording({ title, kind, mode, createdAt, bitrate, skipSilence }) {
  return {
    id: newId('rec'),
    title, kind, mode, createdAt, endedAt: null, status: 'recording',
    elapsedMs: 0, audioMs: 0, bytes: 0, mime: MIME, bitrate,
    skipSilence: !!skipSilence,
    segmentCount: 0, gaps: [], heartbeatAt: createdAt, source: 'native',
    transcript: { status: 'none', engine: null, provider: null, model: null, segmentsDone: 0, updatedAt: createdAt, error: null },
    notes: { status: 'none', backend: null, model: null, updatedAt: createdAt, error: null },
  };
}

/** Duration by decoding, for files whose length native could only estimate. Null when this browser cannot decode AAC. */
async function measureAudioMs(data) {
  const Offline = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  if (!Offline) return null;
  try {
    const buf = await new Offline(1, 1, 16000).decodeAudioData(data.slice(0));
    return Number.isFinite(buf.duration) && buf.duration > 0 ? buf.duration * 1000 : null;
  } catch {
    return null;
  }
}

export class NativeRecorder extends Emitter {
  constructor() {
    super();
    this.state = 'idle';
    this.current = null;
    this._listening = false;
    this._queue = Promise.resolve();   // files are copied strictly one after another
    this._seen = new Set();            // uris queued or stored by this page
    this._tries = new Map();           // uri -> failed fetch count
    this._starting = false;
    this._stopping = null;
    this._timer = null;
    this._resetCounters();
  }

  _resetCounters() {
    this._nextIdx = 0;
    this._storedStarts = new Set();    // startWall of stored segments: the same file is never stored twice
    this._doneAudioMs = 0; this._doneBytes = 0; this._segCount = 0;
    this._liveMs = 0;                  // time spent in the 'recording' state, for the live counter
    this._since = 0;
    this._lastBeat = 0; this._lastSweep = 0;
  }

  // ------------------------------------------------------------------ start

  async start({ title = '', kind = 'other', mode = 'session', _test = {} } = {}) {
    if (this.state !== 'idle' || this._starting || this._stopping) {
      throw new UserError('A recording is already running. Stop it before you start a new one.');
    }
    this._starting = true;
    let recId = null, adopted = false;
    try {
      const plugin = bridge();
      this._listen(plugin);
      // The page may have been reloaded while native kept recording, without recoverInterrupted() having run.
      // Pick that recording up again instead of starting a second one on top of it.
      const status = await plugin.getStatus().catch(() => null);
      if (status?.state && status.state !== 'idle') {
        adopted = true;
        await this._adopt(status);
        throw new UserError('A recording is already running. Stop it before you start a new one.');
      }
      // Files left by an earlier session belong to that recording. Sort them out before new ones appear.
      await this._recoverLeftovers(plugin).catch((err) => console.error('[native-recorder] leftover check failed', err));

      if (!KIND_LABEL[kind]) kind = 'other';
      if (mode !== 'allday') mode = 'session';
      const now = Date.now();
      const bitrate = nativeBitrate();
      const skipSilence = wantsSkipSilence(mode);
      const rec = blankRecording({
        title: String(title || '').trim() || `${KIND_LABEL[kind]}, ${formatClock(now)}`,
        kind, mode, createdAt: now, bitrate, skipSilence,
      });
      await putRecording(rec);
      recId = rec.id;
      await kvSet(ACTIVE_KEY, rec.id);

      this._resetCounters();
      this._seen.clear(); this._tries.clear();
      this.current = rec;

      const segmentSeconds = _test.segmentSeconds ?? Math.max(30, Math.round((Number(getSetting('segmentMinutes')) || 5) * 60));
      // With skipSilence on, native stops writing during long quiet and starts a new file when speech
      // returns, so a skipped stretch arrives as a gap between two segments rather than inside one.
      await plugin.start({ bitrate, segmentSeconds, skipSilence });

      this._setState('recording');
      this._startTimer();
      requestPersist().catch(() => {});
      bus.emit('recordings-changed', { id: rec.id });
      return rec.id;
    } catch (err) {
      if (adopted) throw err;
      // Undo everything so the next attempt starts clean.
      this.current = null;
      this.state = 'idle';
      if (recId) {
        await deleteRecording(recId).catch(() => {});
        await kvDelete(ACTIVE_KEY).catch(() => {});
      }
      throw toUserError(err, 'Recording could not start. Check that nothing else is using the microphone, then try again.');
    } finally {
      this._starting = false;
    }
  }

  // ------------------------------------------------------------------ pause, resume, stop

  pause() {
    if (this.state !== 'recording') return undefined;
    this._setState('paused');
    return Promise.resolve().then(() => bridge().pause()).catch(async (err) => {
      await this._syncState();
      this.emit('error', { error: toUserError(err, 'Recording could not be paused. It is still running.') });
    });
  }

  resume() {
    if (this.state !== 'paused' && this.state !== 'interrupted') return undefined;
    const wasInterrupted = this.state === 'interrupted';
    return Promise.resolve().then(() => bridge().resume()).then(() => {
      // After an interruption native also sends 'resumed'. Whichever arrives first does the bookkeeping.
      if (wasInterrupted) this._onResumed(); else if (this.state === 'paused') this._setState('recording');
    }).catch((err) => {
      this.emit('error', { error: toUserError(err, 'Recording could not be resumed. Close other apps that use the microphone, then try again.') });
    });
  }

  stop() {
    if (this.state === 'idle') return Promise.resolve(null);
    if (!this._stopping) this._stopping = this._stop().finally(() => { this._stopping = null; });
    return this._stopping;
  }

  async _stop({ nativeAlreadyStopped = false } = {}) {
    const rec = this.current;
    const endedAt = Date.now();
    clearInterval(this._timer); this._timer = null;
    const plugin = bridge();
    if (!nativeAlreadyStopped) {
      try { await plugin.stop(); } catch (err) { console.error('[native-recorder] native stop failed', err); }
    }
    // stop() closed the last file. Its event may or may not have arrived yet, so ask for the list.
    const left = await this._sweep().catch((err) => { console.error('[native-recorder] final collection failed', err); return 1; });

    const totals = await this._totals(rec.id);
    const patch = {
      ...totals, status: 'done', endedAt, heartbeatAt: Date.now(), elapsedMs: endedAt - rec.createdAt,
      gaps: rec.gaps, mime: MIME,
    };
    let finished = null;
    try {
      finished = await patchRecording(rec.id, patch);
    } catch (err) {
      console.error('[native-recorder] could not save the finished recording', err);
    }
    finished = finished || { ...rec, ...patch };

    // If a file could not be copied just now it is still on the phone. Keeping the key means the next app
    // start adds it to this recording instead of losing track of where it belongs.
    if (!left) await kvDelete(ACTIVE_KEY).catch(() => {});

    this.current = null;
    this._resetCounters();
    this._setState('idle');
    bus.emit('recordings-changed', { id: rec.id });
    return finished;
  }

  // ------------------------------------------------------------------ recovery

  /**
   * Call once at app start. Three situations:
   *  - native is still recording (only this page was reloaded): carry on with the same recording, return [];
   *  - native is idle but left files behind (the app was killed): store them, finish that recording, return it;
   *  - nothing to do: return [].
   * After this resolves, check `state`: it is 'recording' in the first case.
   */
  async recoverInterrupted() {
    let plugin;
    try { plugin = bridge(); } catch { return []; }
    if (this.state !== 'idle' || this._starting) return [];
    this._listen(plugin);

    let status = { state: 'idle' };
    try { status = (await plugin.getStatus()) || status; } catch (err) { console.error('[native-recorder] status check failed', err); }

    if (status.state && status.state !== 'idle') {
      await this._adopt(status);
      return [];
    }
    return this._recoverLeftovers(plugin);
  }

  /** Native is recording and this page is not: find (or make) the recording it is writing for and carry on. */
  async _adopt(status) {
    const activeId = await kvGet(ACTIVE_KEY);
    let rec = activeId ? await getRecording(activeId) : null;
    if (!rec) {
      // Native is recording but the record of it is gone (app data was cleared). Give the audio a home.
      const createdAt = Number(status.startedAt) || Date.now();
      rec = blankRecording({ title: `Recording, ${formatClock(createdAt)}`, kind: 'other', mode: 'session', createdAt, bitrate: nativeBitrate() });
      await putRecording(rec);
      await kvSet(ACTIVE_KEY, rec.id);
    }
    await this._reattach(rec, status.state);
  }

  /** Native is still recording for `rec`; rebuild this page's view of it. */
  async _reattach(rec, nativeState) {
    this._resetCounters();
    this._seen.clear(); this._tries.clear();
    const metas = await listSegmentMeta(rec.id);
    for (const m of metas) {
      this._nextIdx = Math.max(this._nextIdx, m.idx + 1);
      this._storedStarts.add(m.startWall);
      this._doneAudioMs += m.audioMs || 0; this._doneBytes += m.bytes || 0; this._segCount++;
    }
    this._liveMs = this._doneAudioMs;

    // Reconcile the gap list with what native says now: an interruption may have begun or ended unseen.
    const gaps = Array.isArray(rec.gaps) ? [...rec.gaps] : [];
    const open = gaps.length && gaps[gaps.length - 1].resumedAt === null;
    if (nativeState === 'interrupted' && !open) gaps.push({ at: Date.now(), reason: MISSED_REASON, resumedAt: null });
    if (nativeState === 'recording' && open) gaps[gaps.length - 1] = { ...gaps[gaps.length - 1], resumedAt: Date.now() };
    rec = (await patchRecording(rec.id, { status: 'recording', gaps, heartbeatAt: Date.now() })) || { ...rec, gaps };

    this.current = rec;
    this._setState(['recording', 'paused', 'interrupted'].includes(nativeState) ? nativeState : 'recording');
    this._startTimer();
    bus.emit('recordings-changed', { id: rec.id });
    await this._sweep().catch((err) => console.error('[native-recorder] collection after reload failed', err));
  }

  /** Native is idle. Store any files it still holds and close the recording they belong to. */
  async _recoverLeftovers(plugin) {
    const activeId = await kvGet(ACTIVE_KEY);
    const listed = await plugin.listSegments();
    const segments = [...(listed?.segments || [])].sort((a, b) => a.startWall - b.startWall);
    const recovered = [];

    let rec = activeId ? await getRecording(activeId) : null;
    if (!rec && segments.length) {
      // Audio with no recording to go with it. Never throw audio away: make a recording for it.
      const createdAt = Number(segments[0].startWall) || Date.now();
      rec = blankRecording({ title: `Recovered recording, ${formatClock(createdAt)}`, kind: 'other', mode: 'session', createdAt, bitrate: nativeBitrate() });
      await putRecording(rec);
      await kvSet(ACTIVE_KEY, rec.id);
    }

    if (rec && (segments.length || rec.status !== 'done')) {
      const unfinished = rec.status !== 'done';
      // Mark first: if recovery itself is cut short, the next app start picks it up again.
      if (unfinished) await patchRecording(rec.id, { status: 'interrupted' });

      const metas = await listSegmentMeta(rec.id);
      const starts = new Set(metas.map((m) => m.startWall));
      let nextIdx = metas.reduce((n, m) => Math.max(n, m.idx + 1), 0);
      let failed = 0;
      for (const seg of segments) {
        try {
          if (starts.has(Math.round(Number(seg.startWall)))) { await plugin.deleteSegment({ uri: seg.uri }); continue; }   // stored before the crash
          const meta = await this._storeSegment(plugin, rec.id, nextIdx, seg);
          if (meta) { nextIdx++; starts.add(meta.startWall); }
        } catch (err) {
          failed++;
          console.error('[native-recorder] could not recover a file', err);
        }
      }

      const totals = await this._totals(rec.id);
      let fixed;
      if (unfinished) {
        const endedAt = Math.max(rec.createdAt, rec.heartbeatAt || 0, totals.lastEnd);
        const gaps = Array.isArray(rec.gaps) ? [...rec.gaps] : [];
        // If the recording was already interrupted when the app died, that open gap already tells the story.
        if (!gaps.length || gaps[gaps.length - 1].resumedAt !== null) gaps.push({ at: endedAt, reason: CRASH_REASON, resumedAt: null });
        fixed = await patchRecording(rec.id, {
          audioMs: totals.audioMs, bytes: totals.bytes, segmentCount: totals.segmentCount,
          status: 'done', endedAt, gaps, elapsedMs: Math.max(rec.elapsedMs || 0, endedAt - rec.createdAt),
        });
      } else {
        fixed = await patchRecording(rec.id, { audioMs: totals.audioMs, bytes: totals.bytes, segmentCount: totals.segmentCount });
      }
      if (fixed) { recovered.push(fixed); bus.emit('recordings-changed', { id: fixed.id }); }
      if (!failed) await kvDelete(ACTIVE_KEY);
    } else if (activeId && !segments.length) {
      await kvDelete(ACTIVE_KEY);
    }

    // Any other native recording still marked as running is dead too: native is idle.
    for (const other of await listRecordings()) {
      if (other.source !== 'native' || other.status === 'done' || other.id === rec?.id) continue;
      const totals = await this._totals(other.id);
      const endedAt = Math.max(other.createdAt, other.heartbeatAt || 0, totals.lastEnd);
      const gaps = Array.isArray(other.gaps) ? [...other.gaps] : [];
      if (!gaps.length || gaps[gaps.length - 1].resumedAt !== null) gaps.push({ at: endedAt, reason: CRASH_REASON, resumedAt: null });
      const fixed = await patchRecording(other.id, {
        audioMs: totals.audioMs, bytes: totals.bytes, segmentCount: totals.segmentCount,
        status: 'done', endedAt, gaps, elapsedMs: Math.max(other.elapsedMs || 0, endedAt - other.createdAt),
      });
      if (fixed) { recovered.push(fixed); bus.emit('recordings-changed', { id: fixed.id }); }
    }
    return recovered;
  }

  // ------------------------------------------------------------------ collecting finished files

  /** Copy one native file into IndexedDB as segment `idx`, then delete the file. Returns the stored meta, or null for an empty file. */
  async _storeSegment(plugin, recId, idx, seg) {
    const url = capacitor().convertFileSrc(seg.uri);
    const res = await fetch(url);
    // Media files come back from the iOS bridge without an HTTP status, which fetch reports as 0.
    if (!res.ok && res.status !== 0) throw new Error(`Could not read ${seg.uri} (status ${res.status})`);
    const data = await res.arrayBuffer();
    if (!data.byteLength) {
      if (Number(seg.bytes) > 0) throw new Error(`Read nothing from ${seg.uri}`);
      await plugin.deleteSegment({ uri: seg.uri });
      return null;
    }

    const startWall = Math.round(Number(seg.startWall));
    let audioMs = Math.round(Number(seg.audioMs) || 0);
    // A file cut off by a crash has an estimated length. Decoding it gives the real one where the platform can.
    if (seg.truncated || audioMs <= 0) audioMs = Math.round((await measureAudioMs(data)) ?? audioMs) || Math.max(0, Math.round(Number(seg.endWall) - startWall));
    const meta = {
      recId, idx, startWall,
      // Each native file holds one unbroken stretch of audio, so its end is its start plus its length.
      endWall: seg.truncated ? startWall + audioMs : Math.round(Number(seg.endWall) || startWall + audioMs),
      audioMs, bytes: data.byteLength, mime: seg.mime || MIME,
      timeline: [{ t: 0, wall: startWall }],
      truncated: !!seg.truncated,
    };
    await putSegment({ ...meta, data });
    // Only now is it safe to delete. If this fails the file shows up again and is recognised by its start time.
    await plugin.deleteSegment({ uri: seg.uri }).catch((err) => console.warn('[native-recorder] could not delete a copied file', err));
    return meta;
  }

  _enqueue(seg) {
    if (!seg?.uri || this._seen.has(seg.uri)) return;
    this._seen.add(seg.uri);
    this._queue = this._queue.then(() => this._collect(seg)).catch((err) => console.error('[native-recorder] collection failed', err));
  }

  async _collect(seg) {
    const rec = this.current;
    if (!rec) { this._seen.delete(seg.uri); return; }   // nothing is recording; recoverInterrupted() deals with it
    const plugin = bridge();
    // A file from before this recording began belongs to an earlier one and is left for recovery.
    if (Number(seg.endWall) < rec.createdAt - 2000) return;
    if (this._storedStarts.has(Math.round(Number(seg.startWall)))) {
      await plugin.deleteSegment({ uri: seg.uri }).catch(() => {});
      return;
    }
    let meta;
    try {
      meta = await this._storeSegment(plugin, rec.id, this._nextIdx, seg);
    } catch (err) {
      // Leave the file where it is and let a later sweep try again. Tell the person once if it keeps failing.
      const tries = (this._tries.get(seg.uri) || 0) + 1;
      this._tries.set(seg.uri, tries);
      this._seen.delete(seg.uri);
      if (tries === MAX_FETCH_TRIES) {
        this.emit('error', { error: new UserError('Part of this recording could not be moved into the library yet. It is still on the phone and Longhand will keep trying. Check that the phone has free storage.', { cause: err }) });
      }
      throw err;
    }
    if (!meta) return;
    this._nextIdx++;
    this._storedStarts.add(meta.startWall);
    this._doneAudioMs += meta.audioMs; this._doneBytes += meta.bytes; this._segCount++;
    this.emit('segment', { recId: rec.id, idx: meta.idx });
    if (!this._stopping) this._heartbeat();
  }

  /** Ask native for every finished file and collect them in order. Resolves with the number still left on the phone. */
  async _sweep() {
    const plugin = bridge();
    this._lastSweep = Date.now();
    const listed = await plugin.listSegments();
    const segments = [...(listed?.segments || [])].sort((a, b) => a.startWall - b.startWall);
    for (const seg of segments) this._enqueue(seg);
    await this._queue;
    if (!segments.length) return 0;
    const after = await plugin.listSegments();
    const createdAt = this.current?.createdAt ?? 0;
    return (after?.segments || []).filter((s) => Number(s.endWall) >= createdAt - 2000).length;
  }

  async _totals(recId) {
    const metas = await listSegmentMeta(recId);
    return {
      audioMs: metas.reduce((n, s) => n + (s.audioMs || 0), 0),
      bytes: metas.reduce((n, s) => n + (s.bytes || 0), 0),
      segmentCount: metas.length,
      lastEnd: metas.reduce((m, s) => Math.max(m, s.endWall || 0), 0),
    };
  }

  // ------------------------------------------------------------------ native events

  _listen(plugin) {
    if (this._listening) return;
    this._listening = true;
    const on = (name, fn) => {
      try {
        // Returns a handle, or a promise of one, depending on how the bridge was loaded. Neither is needed:
        // the recorder lives as long as the page.
        const handle = plugin.addListener(name, (data) => { try { fn(data || {}); } catch (err) { console.error(`[native-recorder] ${name} handler failed`, err); } });
        if (handle && typeof handle.catch === 'function') handle.catch(() => {});
      } catch (err) {
        console.error('[native-recorder] could not listen for', name, err);
      }
    };
    on('segmentClosed', (seg) => this._enqueue(seg));
    on('interrupted', ({ reason }) => this._onInterrupted(reason));
    on('resumed', () => this._onResumed());
    on('level', ({ rms }) => {
      if (this.state !== 'recording') return;
      const level = Math.min(1, Math.max(0, Number(rms) || 0));
      this.emit('level', { rms: level, speaking: level >= SPEAKING_RMS });
    });
    // Android only: the person tapped Stop on the recording notification.
    on('stopped', () => {
      if (this.state === 'idle' || this._stopping) return;
      this._stopping = this._stop({ nativeAlreadyStopped: true }).finally(() => { this._stopping = null; });
    });
    // Coming back to the app is the moment to catch up on files closed while the page was asleep.
    globalThis.document?.addEventListener('visibilitychange', () => {
      if (!document.hidden && this.state !== 'idle' && !this._stopping) this._sweep().catch(() => {});
    });
  }

  _onInterrupted(reason) {
    if (this.state === 'idle' || this.state === 'interrupted' || !this.current) return;
    const text = String(reason || '').trim() || 'Recording was interrupted.';
    const rec = this.current;
    rec.gaps = [...(rec.gaps || []), { at: Date.now(), reason: text, resumedAt: null }];
    patchRecording(rec.id, { gaps: rec.gaps }).catch(() => {});
    this._setState('interrupted');
    this.emit('interrupted', { reason: text });
  }

  _onResumed() {
    if (this.state !== 'interrupted' || !this.current) return;
    const rec = this.current;
    const gaps = [...(rec.gaps || [])];
    const last = gaps[gaps.length - 1];
    if (last && last.resumedAt === null) gaps[gaps.length - 1] = { ...last, resumedAt: Date.now() };
    rec.gaps = gaps;
    patchRecording(rec.id, { gaps }).catch(() => {});
    this._setState('recording');
    this.emit('resumed', {});
  }

  /** Ask native what is really going on; used when a command failed and our picture may be wrong. */
  async _syncState() {
    try {
      const status = await bridge().getStatus();
      if (this.current && ['recording', 'paused', 'interrupted'].includes(status?.state)) this._setState(status.state);
    } catch {}
  }

  // ------------------------------------------------------------------ state, clock, heartbeat

  _setState(state) {
    if (state === this.state) return;
    const now = Date.now();
    if (this.state === 'recording' && this._since) this._liveMs += now - this._since;
    this._since = state === 'recording' ? now : 0;
    this.state = state;
    this.emit('state', { state });
  }

  _counters() {
    const rec = this.current;
    const now = Date.now();
    // Files still being written or waiting to be copied are not in the stored totals yet, so the live figures
    // are an estimate from the time spent recording. stop() replaces them with the exact sums.
    const audioMs = Math.max(this._doneAudioMs, Math.round(this._liveMs + (this.state === 'recording' && this._since ? now - this._since : 0)));
    const bytes = Math.max(this._doneBytes, Math.round((audioMs / 1000) * ((rec?.bitrate || 24000) / 8)));
    return { elapsedMs: rec ? now - rec.createdAt : 0, audioMs, bytes };
  }

  _startTimer() {
    clearInterval(this._timer);
    this._lastBeat = Date.now(); this._lastSweep = Date.now();
    this._timer = setInterval(() => this._onTimer(), TICK_MS);
  }

  _onTimer() {
    if (this.state === 'idle' || !this.current) return;
    this.emit('tick', this._counters());
    const now = Date.now();
    if (now - this._lastBeat >= HEARTBEAT_MS) this._heartbeat();
    // Events can be missed while the page sleeps behind a locked screen, so look at the list now and then.
    if (now - this._lastSweep >= SWEEP_MS && !this._stopping) this._sweep().catch(() => {});
  }

  _heartbeat() {
    const rec = this.current;
    if (!rec) return;
    this._lastBeat = Date.now();
    const c = this._counters();
    Object.assign(rec, { heartbeatAt: this._lastBeat, elapsedMs: c.elapsedMs, audioMs: c.audioMs, bytes: c.bytes, segmentCount: this._segCount });
    patchRecording(rec.id, { heartbeatAt: rec.heartbeatAt, elapsedMs: c.elapsedMs, audioMs: c.audioMs, bytes: c.bytes, segmentCount: this._segCount })
      .catch((err) => console.warn('[native-recorder] heartbeat failed', err));
  }
}

export default NativeRecorder;
