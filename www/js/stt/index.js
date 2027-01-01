// Transcription: turns a recording's stored segments into TranscriptParts, one segment at a time, so a job can
// be cancelled, crash or lose its connection and carry on later from where it stopped.
import { bus } from '../core/events.js';
import { UserError } from '../core/util.js';
import { getSetting } from '../core/settings.js';
import {
  getRecording, patchRecording, listSegmentMeta, getSegment,
  putTranscriptPart, listTranscriptParts, clearTranscript, clearNotes, kvGet, kvSet,
} from '../core/db.js';
import { CLOUD_PROVIDERS, providerById, resolveCloudModel, priceFor, transcribeSegmentCloud, testCloudKey } from './cloud.js';
import { DEVICE_MODELS, deviceModelById, deviceSupport, acquireSession, releaseSession, waitForDeviceTurn, transcribeSegmentDevice } from './device.js';
import { buildParagraphs, wallAt } from './paragraphs.js';

export { CLOUD_PROVIDERS, DEVICE_MODELS, buildParagraphs, wallAt, deviceSupport, testCloudKey };

const CLOUD_PARALLEL = 2;
const EMPTY_TRANSCRIPT = { status: 'none', engine: null, provider: null, model: null, segmentsDone: 0, updatedAt: 0, error: null };

const abortError = () => new DOMException('Aborted', 'AbortError');
const isAbort = (err) => err?.name === 'AbortError';
const lockName = (recId) => `longhand-stt-${recId}`;

// Recordings with a job running in this tab.
const running = new Set();

/** True while this tab is transcribing the recording. */
export function isTranscribing(recId) { return running.has(recId); }

async function patchTranscript(recId, changes) {
  const next = await patchRecording(recId, (rec) => ({
    transcript: { ...EMPTY_TRANSCRIPT, ...(rec.transcript || {}), ...changes, updatedAt: Date.now() },
  }));
  bus.emit('transcript-changed', { recId });
  return next;
}

/**
 * Notes point at paragraphs by number (P0001...), and the numbers are worked out afresh from whatever parts
 * are stored. As soon as a part is added or replaced, stored notes point at the wrong paragraphs: headings
 * land above other text and verses get the wrong time. So notes are removed whenever the transcript changes;
 * the person generates them again from the new text.
 */
async function dropNotes(recId) {
  const rec = await getRecording(recId);
  if (!rec || !rec.notes || rec.notes.status === 'none') return;
  await clearNotes(recId);
  await patchRecording(recId, (r) => ({ notes: { ...(r.notes || {}), status: 'none', error: null, updatedAt: Date.now() } }));
  bus.emit('notes-changed', { recId });
}

/** Last stretch of a part's text, used as context for the next upload. */
const tailText = (items) => (items || []).map((i) => i.text).join(' ').slice(-400);

function report(onProgress, p) {
  if (!onProgress) return;
  try { onProgress(p); } catch (err) { console.error('[stt] onProgress handler failed', err); }
}

/** Run fn over items with a few in flight. The first failure stops the others; all lanes settle before it throws. */
async function runLanes(items, limit, fn, inner) {
  let next = 0, failure = null;
  const lane = async () => {
    while (next < items.length && !failure && !inner.signal.aborted) {
      const item = items[next++];
      try { await fn(item); } catch (err) {
        // Keep the real cause: the other lane fails with an abort only because this one stopped it.
        if (!failure || (isAbort(failure) && !isAbort(err))) failure = err;
        inner.abort();
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane));
  if (failure) throw failure;
  if (inner.signal.aborted) throw abortError();
}

function remainingPhrase(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const min = ms / 60000;
  if (min < 1) return 'Less than a minute left.';
  if (min < 90) return `About ${Math.round(min)} ${Math.round(min) === 1 ? 'minute' : 'minutes'} left.`;
  return `About ${(min / 60).toFixed(1)} hours left.`;
}

/** Keep the screen on during a long on-device job so the computer does not sleep half way through. */
async function holdWakeLock() {
  let lock = null, released = false;
  const acquire = async () => {
    if (released || !('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
    try { lock = await navigator.wakeLock.request('screen'); } catch { /* not allowed right now; not fatal */ }
  };
  const onVisible = () => { if (document.visibilityState === 'visible') acquire(); };   // the lock drops when the tab is hidden
  document.addEventListener('visibilitychange', onVisible);
  await acquire();
  return () => {
    released = true;
    document.removeEventListener('visibilitychange', onVisible);
    try { lock?.release?.().catch(() => {}); } catch { /* ignore */ }
  };
}

/** A truncated segment (rebuilt after a crash) that cannot be read should not block the rest of the job. */
const skippable = (seg, err) => !!seg.truncated && (err?.badAudio === true || err?.code === 'decode');

/**
 * Cloud only. A service can turn down an upload for reasons that have nothing to do with the audio (a wrong
 * key, a model it does not know), and some word that just like a bad file. So a truncated segment is written
 * off as unreadable only once another upload of the same job has gone through with the same key and model.
 * Until then it waits here; if nothing ever goes through, the job fails with the service's own message.
 */
function unreadableLater(ctx, meta, err) {
  (ctx.deferred ||= []).push({ meta, err });
}
async function settleUnreadable(ctx) {
  const waiting = ctx.deferred || [];
  if (!waiting.length) return;
  if (!ctx.state.uploaded) throw waiting[0].err;
  for (const { meta } of waiting) await ctx.savePart(meta, [], { note: 'unreadable' });
}

async function resolveJob({ engine, provider, model }) {
  const eng = engine || getSetting('sttEngine') || 'cloud';
  if (eng === 'cloud') {
    const prov = providerById(provider || getSetting('cloudProvider') || 'groq').id;
    return { engine: 'cloud', provider: prov, model: resolveCloudModel(prov, model) };
  }
  if (eng === 'device') {
    let id = model || getSetting('deviceModel') || 'auto';
    if (id === 'auto') id = (await deviceSupport()).recommendedModel;
    return { engine: 'device', provider: null, model: deviceModelById(id).id };
  }
  throw new UserError('Choose how to transcribe: in the cloud or on this device.');
}

/**
 * Transcribe a recording. Safe to call again after a cancel, a crash or an error: segments that already have a
 * TranscriptPart are skipped unless redo is true.
 * Resolves { status:'done', segmentsDone, segmentsTotal }. Rejects with a UserError, or an AbortError on cancel.
 */
export async function transcribeRecording(recId, opts = {}) {
  const rec = await getRecording(recId);
  if (!rec) throw new UserError('That recording could not be found. It may have been deleted.');
  if (running.has(recId)) throw new UserError('This recording is already being transcribed.', { code: 'busy' });

  const job = await resolveJob(opts);
  // Checks that need no work yet: fail before touching the stored status so an earlier transcript keeps its state.
  if (job.engine === 'cloud') {
    const p = providerById(job.provider);
    if (p.id !== 'custom' && !getSetting(p.keySetting)) {
      throw new UserError(`Add your ${p.label} key in Settings first. The Help page shows how to get one in three steps.`, { code: 'no-key' });
    }
  }
  const segments = await listSegmentMeta(recId);
  if (!segments.length) throw new UserError('This recording has no audio to transcribe yet.', { code: 'no-audio' });
  if (running.has(recId)) throw new UserError('This recording is already being transcribed.', { code: 'busy' });

  running.add(recId);
  try {
    // The lock stops a second tab from transcribing the same recording, and tells the browser this tab is busy.
    if (navigator.locks?.request) {
      return await navigator.locks.request(lockName(recId), { ifAvailable: true }, async (lock) => {
        if (!lock) throw new UserError('This recording is being transcribed in another tab or window.', { code: 'busy' });
        return runJob(recId, job, segments, opts);
      });
    }
    return await runJob(recId, job, segments, opts);
  } finally {
    running.delete(recId);
  }
}

async function runJob(recId, job, segments, { redo = false, onProgress, signal, _test } = {}) {
  const inner = new AbortController();
  const onOuterAbort = () => inner.abort();
  if (signal?.aborted) inner.abort(); else signal?.addEventListener('abort', onOuterAbort, { once: true });

  try {
    if (redo) { await clearTranscript(recId); await dropNotes(recId); }
    const existing = redo ? [] : await listTranscriptParts(recId);
    const have = new Set(existing.map((p) => p.segIdx));
    const todo = segments.filter((s) => !have.has(s.idx));
    const total = segments.length;
    const state = { done: total - todo.length, uploaded: 0, notesDropped: redo };

    await patchTranscript(recId, { status: 'running', engine: job.engine, provider: job.provider, model: job.model, segmentsDone: state.done, error: null });

    /** Store one finished segment. This write is what makes the job resumable. */
    const savePart = async (meta, items, extra = {}) => {
      // A new part shifts the paragraph numbers that stored notes refer to (see dropNotes).
      if (!state.notesDropped) { state.notesDropped = true; await dropNotes(recId); }
      await putTranscriptPart({ recId, segIdx: meta.idx, engine: job.engine, provider: job.provider, model: job.model, at: Date.now(), items, ...extra });
      state.done++;
      const rec = await patchTranscript(recId, { segmentsDone: state.done });
      if (!rec) {                       // the recording was deleted while we worked: leave nothing behind
        await clearTranscript(recId);
        throw abortError();
      }
    };

    const ctx = { recId, job, total, todo, existing, state, inner, onProgress, savePart, _test };
    if (todo.length) {
      if (job.engine === 'cloud') await runCloud(ctx); else await runDevice(ctx);
    }

    await patchTranscript(recId, { status: 'done', segmentsDone: state.done, error: null });
    report(onProgress, { phase: 'transcribing', done: total, total, fraction: 1, message: 'Transcript ready.' });
    bus.emit('recordings-changed', { id: recId });
    return { status: 'done', segmentsDone: state.done, segmentsTotal: total };
  } catch (err) {
    if (isAbort(err) || (inner.signal.aborted && signal?.aborted)) {
      // Cancelled: what is done stays done, and the next call picks up the rest.
      await patchTranscript(recId, { status: 'partial', error: null }).catch(() => {});
      bus.emit('recordings-changed', { id: recId });
      throw abortError();
    }
    const shown = err instanceof UserError
      ? err
      : new UserError('Transcription stopped because something unexpected went wrong. Try again. The parts already done are kept.', { cause: err });
    if (!(err instanceof UserError)) console.error('[stt] job failed', err);
    await patchTranscript(recId, { status: 'error', error: shown.message }).catch(() => {});
    bus.emit('recordings-changed', { id: recId });
    throw shown;
  } finally {
    signal?.removeEventListener('abort', onOuterAbort);
  }
}

async function runCloud(ctx) {
  const { recId, job, total, todo, existing, state, inner, onProgress, savePart, _test } = ctx;
  // Text of finished segments, kept short: only the tail is ever used, as context for the segment after it.
  const tails = new Map(existing.map((p) => [p.segIdx, tailText(p.items)]));
  const progress = () => report(onProgress, {
    phase: 'transcribing', done: state.done, total, fraction: state.done / total,
    message: `Transcribed ${state.done} of ${total} ${total === 1 ? 'part' : 'parts'}.`,
  });
  progress();

  const one = async (meta) => {
    const seg = await getSegment(recId, meta.idx);        // one segment's audio in memory per lane
    if (!seg) throw abortError();                         // deleted under us
    let items = [], extra = {};
    if (seg.data && seg.data.byteLength > 0) {
      try {
        items = await transcribeSegmentCloud(seg, {
          provider: job.provider, model: job.model,
          // The segment just before this one when it is finished; with two uploads in flight it may be the one before that.
          prevText: tails.get(meta.idx - 1) ?? tails.get(meta.idx - 2) ?? '',
          signal: inner.signal, retryBaseMs: _test?.retryBaseMs,
        });
        state.uploaded++;
      } catch (err) {
        if (!skippable(seg, err)) throw err;
        if (!state.uploaded) { unreadableLater(ctx, meta, err); return; }
        extra = { note: 'unreadable' };
      }
    }
    tails.set(meta.idx, tailText(items));
    await savePart(meta, items, extra);
    progress();
  };

  // The first upload goes alone: a wrong key or an empty account fails once instead of twice, and the second
  // upload gets the first one's text as context. After that, two at a time.
  await runLanes(todo.slice(0, 1), 1, one, inner);
  await runLanes(todo.slice(1), CLOUD_PARALLEL, one, inner);
  await settleUnreadable(ctx);
  progress();
}

async function runDevice({ recId, job, total, todo, state, inner, onProgress, savePart, _test }) {
  const modelInfo = deviceModelById(job.model);
  const signal = inner.signal;
  const releaseWake = await holdWakeLock();
  let session = null, endTurn = null;
  try {
    let transcribePiece = _test?.transcribePiece;
    if (!transcribePiece) {
      // One on-device job at a time: the worker holds a single model, and a second job loading another model
      // would swap it under the first.
      endTurn = await waitForDeviceTurn(signal, () => report(onProgress, {
        phase: 'model', done: state.done, total, fraction: 0, message: 'Waiting for another on-device transcription to finish.',
      }));
      session = acquireSession();
      report(onProgress, { phase: 'model', done: state.done, total, fraction: 0, message: 'Getting the speech model ready.' });
      await session.load(modelInfo, ({ fraction, loadedBytes, totalBytes }) => {
        const mb = (n) => Math.round(n / 1e6);
        report(onProgress, {
          phase: 'model', done: state.done, total, fraction,
          message: `Downloading the speech model: ${mb(loadedBytes)} of ${mb(totalBytes)} MB. This only happens once.`,
        });
      }, signal);
      transcribePiece = (pcm) => session.transcribe(pcm, signal);
    }

    const todoAudioMs = todo.reduce((sum, s) => sum + (s.audioMs || 0), 0);
    const startedAt = performance.now();
    let audioMsDone = 0;
    const progress = (meta, pieceFraction) => {
      const within = meta ? pieceFraction : 0;
      const doneAudio = audioMsDone + (meta ? (meta.audioMs || 0) * within : 0);
      const elapsed = performance.now() - startedAt;
      // Wait for a little real work before guessing, or the first estimate is wild.
      const eta = doneAudio > 15000 && elapsed > 3000 ? remainingPhrase((todoAudioMs - doneAudio) * (elapsed / doneAudio)) : '';
      const part = Math.min(total, state.done + 1);
      report(onProgress, {
        phase: 'transcribing', done: state.done, total, fraction: Math.min(1, (state.done + within) / total),
        message: `Transcribing part ${part} of ${total} on this device.${eta ? ' ' + eta : ''}`,
      });
    };
    progress(null, 0);

    for (const meta of todo) {                            // strictly one segment, one inference at a time
      if (signal.aborted) throw abortError();
      const seg = await getSegment(recId, meta.idx);
      if (!seg) throw abortError();
      let items = [], extra = {};
      if (seg.data && seg.data.byteLength > 0) {
        try {
          ({ items } = await transcribeSegmentDevice(seg, {
            modelInfo, transcribePiece, signal,
            onPiece: ({ done, total: pieces }) => progress(meta, done / pieces),
          }));
        } catch (err) {
          if (!skippable(seg, err)) throw err;
          extra = { note: 'unreadable' };
        }
      }
      await savePart(meta, items, extra);
      audioMsDone += meta.audioMs || 0;
      progress(null, 0);
    }

    // Remember how fast this device really is, so the next estimate is honest.
    const elapsed = performance.now() - startedAt;
    if (session && audioMsDone > 30000 && elapsed > 0) {
      await kvSet(`stt:speed:${modelInfo.id}`, { speed: audioMsDone / elapsed, backend: session.backend, at: Date.now() }).catch(() => {});
    }
  } finally {
    releaseWake();
    if (session) releaseSession();
    endTurn?.();
  }
}

export async function getParagraphs(recId) {
  return buildParagraphs(await listTranscriptParts(recId));
}

// Rough "hours of audio per hour of waiting" before this device has been measured. Deliberately cautious.
const GUESSED_SPEED = { webgpu: 10, wasm: 2 };

/**
 * What a job would involve. audioMs, segments and costUsd describe the whole recording (costUsd is null for
 * on-device and for providers without a known price). The remaining* fields cover only what is not yet
 * transcribed; estimatedMs is a rough waiting time for the on-device engine (null for cloud).
 */
export async function estimateJob(recId, { engine, provider, model } = {}) {
  const rec = await getRecording(recId);
  if (!rec) throw new UserError('That recording could not be found. It may have been deleted.');
  const segments = await listSegmentMeta(recId);
  const parts = await listTranscriptParts(recId);
  const have = new Set(parts.map((p) => p.segIdx));
  const left = segments.filter((s) => !have.has(s.idx));
  const sum = (list) => list.reduce((n, s) => n + (s.audioMs || 0), 0);
  const audioMs = sum(segments) || rec.audioMs || 0;
  const remainingAudioMs = sum(left);

  // A job that died with the tab (crash, closed laptop) leaves 'running' behind. Nothing is running: say so.
  if (rec.transcript?.status === 'running' && !running.has(recId)) {
    let heldElsewhere = false;
    try { heldElsewhere = !!(await navigator.locks?.query?.())?.held?.some((l) => l.name === lockName(recId)); } catch { heldElsewhere = false; }
    if (!heldElsewhere) {
      const status = !parts.length ? 'none' : left.length ? 'partial' : 'done';
      await patchTranscript(recId, { status, segmentsDone: parts.length });
    }
  }

  const job = await resolveJob({ engine, provider, model });
  const out = {
    audioMs, segments: segments.length, costUsd: null,
    remainingAudioMs, remainingSegments: left.length, remainingCostUsd: null, estimatedMs: null,
    engine: job.engine, provider: job.provider, model: job.model,
  };
  if (job.engine === 'cloud') {
    const price = priceFor(job.provider, job.model);
    if (price != null) {
      out.costUsd = (audioMs / 3600000) * price;
      out.remainingCostUsd = (remainingAudioMs / 3600000) * price;
    }
  } else {
    const measured = await kvGet(`stt:speed:${job.model}`).catch(() => undefined);
    const speed = measured?.speed || GUESSED_SPEED[(await deviceSupport()).webgpu ? 'webgpu' : 'wasm'];
    out.estimatedMs = Math.round(remainingAudioMs / speed);
    out.estimateMeasured = !!measured?.speed;
  }
  return out;
}
