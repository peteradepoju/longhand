// On-device transcription, main-thread side: owns the worker, reports model download progress, decodes one
// stored segment at a time and feeds it to the model piece by piece.
import { UserError } from '../core/util.js';
import { isPhone } from '../core/platform.js';
import { wallRange } from './paragraphs.js';
import { cleanText, isJunkText } from './text.js';
import { decodeTo16k, splitByEnergy, SAMPLE_RATE } from './pcm.js';

// maxPieceSec: the longest stretch of audio the model takes in one go (Moonshine was trained on short
// utterances; Whisper works in 30 second windows). sizeMb is the approximate one-time download.
export const DEVICE_MODELS = [
  {
    id: 'moonshine-tiny', label: 'Moonshine Tiny (fastest)', sizeMb: 55, hfRepo: 'onnx-community/moonshine-tiny-ONNX',
    note: 'Quick on any laptop or phone. Fine for clear speech close to the microphone.',
    family: 'moonshine', maxPieceSec: 20,
  },
  {
    id: 'moonshine-base', label: 'Moonshine Base (recommended on laptops)', sizeMb: 135, hfRepo: 'onnx-community/moonshine-base-ONNX',
    note: 'More accurate. Best on a laptop from the last few years.',
    family: 'moonshine', maxPieceSec: 20,
  },
  {
    id: 'whisper-base.en', label: 'Whisper Base English', sizeMb: 145, hfRepo: 'onnx-community/whisper-base.en',
    note: 'Slower, and steadier with long sentences and background noise.',
    family: 'whisper', maxPieceSec: 28,
  },
];

export const MODEL_DOWNLOAD_MESSAGE = 'The on-device model could not be downloaded. Check the connection and try again. It only needs to download once.';

const abortError = () => new DOMException('Aborted', 'AbortError');

export function deviceModelById(id) {
  const m = DEVICE_MODELS.find((x) => x.id === id);
  if (!m) throw new UserError('That on-device model is not available. Pick another one in Settings.');
  return m;
}

/** What this device can do, in words the Settings screen can show as they are. */
export async function deviceSupport() {
  let webgpu = false;
  try { webgpu = !!(navigator.gpu && await navigator.gpu.requestAdapter()); } catch { webgpu = false; }
  const recommendedModel = webgpu ? 'moonshine-base' : 'moonshine-tiny';
  let warning = '';
  if (typeof WebAssembly === 'undefined' || typeof Worker === 'undefined') {
    warning = 'This browser cannot run speech models. Use cloud transcription instead.';
  } else if (isPhone()) {
    warning = 'On a phone this is slow and uses a lot of battery. Keep the app open and plugged in, or use cloud transcription for long recordings.';
  } else if (!webgpu) {
    // Measured with Moonshine Tiny in Chromium without WebGPU on a 4-core machine: about 8 times faster than
    // real time (tests/device.spec.mjs). The wording leaves room for older laptops.
    warning = 'This computer has no graphics acceleration available to the browser, so transcribing here is slower. Allow roughly 10 to 30 minutes for each hour of recording. Cloud transcription is much faster.';
  }
  return { webgpu, recommendedModel, warning };
}

function toUserError(msg) {
  if (msg.code === 'model-download') return new UserError(MODEL_DOWNLOAD_MESSAGE, { code: 'model-download', cause: msg.message });
  if (msg.code === 'out-of-memory') {
    return new UserError('This device ran out of memory for the on-device model. Pick a smaller model in Settings, or use cloud transcription.', { code: 'out-of-memory', cause: msg.message });
  }
  return new UserError('On-device transcription could not run on this device. Try a smaller model in Settings, or use cloud transcription.', { code: 'device-failed', cause: msg.message });
}

/**
 * One worker with one loaded model. Kept alive briefly between jobs because loading a model takes several
 * seconds, then shut down so a few hundred megabytes of weights do not sit in memory.
 */
class DeviceSession {
  constructor() {
    this.worker = new Worker(new URL('./device-worker.js', import.meta.url), { type: 'module' });
    this.pending = new Map();
    this.seq = 0;
    this.onProgress = null;
    this.backend = null;
    this.dead = false;
    this.worker.onmessage = (e) => this._onMessage(e.data || {});
    // Fires when the worker script itself cannot start (blocked file, unsupported browser).
    this.worker.onerror = (e) => { e.preventDefault?.(); this._fail(toUserError({ code: 'failed', message: e.message || 'worker error' })); };
  }

  _onMessage(msg) {
    if (msg.type === 'progress') { this.onProgress?.(msg); return; }
    const waiter = this.pending.get(msg.id);
    if (!waiter) return;
    this.pending.delete(msg.id);
    if (msg.type === 'error') waiter.reject(toUserError(msg)); else waiter.resolve(msg);
  }

  _fail(err) {
    this.dead = true;
    for (const w of this.pending.values()) w.reject(err);
    this.pending.clear();
    try { this.worker.terminate(); } catch { /* already gone */ }
  }

  _call(message, transfer = [], signal) {
    if (this.dead) return Promise.reject(toUserError({ code: 'failed', message: 'worker stopped' }));
    if (signal?.aborted) return Promise.reject(abortError());
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      // Inference cannot be interrupted part-way, so cancelling means stopping the worker. The model files stay
      // in the browser cache, so the next job only has to load them again, not download them.
      const onAbort = () => this._fail(abortError());
      signal?.addEventListener('abort', onAbort, { once: true });
      const done = (fn) => (v) => { signal?.removeEventListener('abort', onAbort); fn(v); };
      this.pending.set(id, { resolve: done(resolve), reject: done(reject) });
      this.worker.postMessage({ ...message, id }, transfer);
    });
  }

  /** Load (and on first use download) a model. onProgress({ fraction, loadedBytes, totalBytes }). */
  async load(modelInfo, onProgress, signal) {
    const files = new Map();
    const expected = modelInfo.sizeMb * 1e6 * 0.7;   // files are announced one by one; this keeps the bar from jumping back
    let best = 0;
    this.onProgress = (p) => {
      if (!p.file) return;
      if (p.status === 'progress' && p.total > 0) files.set(p.file, { loaded: p.loaded, total: p.total });
      let loaded = 0, total = 0;
      for (const f of files.values()) { loaded += f.loaded; total += f.total; }
      if (!total) return;
      best = Math.max(best, Math.min(1, loaded / Math.max(total, expected)));
      onProgress?.({ fraction: best, loadedBytes: loaded, totalBytes: Math.max(total, loaded) });
    };
    try {
      const res = await this._call({ type: 'load', model: { id: modelInfo.id, hfRepo: modelInfo.hfRepo, family: modelInfo.family } }, [], signal);
      this.backend = res.backend;
      return res;
    } finally {
      this.onProgress = null;
    }
  }

  async transcribe(pcm, signal) {
    const res = await this._call({ type: 'transcribe', pcm }, [pcm.buffer], signal);
    this.backend = res.backend || this.backend;
    return res.text;
  }

  info() { return this._call({ type: 'info' }); }

  dispose() { this._fail(abortError()); }
}

let shared = null, idleTimer = null, users = 0;
const IDLE_MS = 90_000;

/** The shared session, created on demand. Every call must be paired with one releaseSession(). */
export function acquireSession() {
  clearTimeout(idleTimer);
  if (!shared || shared.dead) shared = new DeviceSession();
  users++;
  return shared;
}

/** Call when a job ends. The worker is stopped after a short idle period, but only once nobody is using it:
 *  stopping it under a job that is still running would end that job without a word. */
export function releaseSession() {
  users = Math.max(0, users - 1);
  clearTimeout(idleTimer);
  if (users > 0) return;
  idleTimer = setTimeout(() => { if (users === 0) { shared?.dispose(); shared = null; } }, IDLE_MS);
}

let turn = Promise.resolve(), inLine = 0;

/**
 * On-device jobs run one after another. Resolves, when it is this job's turn, with a function to call when the
 * job is over. Rejects with an AbortError if the job is cancelled while it waits. onWait() is called when
 * another job is ahead.
 */
export async function waitForDeviceTurn(signal, onWait) {
  let done;
  const mine = new Promise((resolve) => { done = () => { inLine--; resolve(); }; });
  if (inLine++ > 0) onWait?.();
  const before = turn;
  turn = before.then(() => mine);
  try {
    await new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(abortError()); return; }
      signal?.addEventListener('abort', () => reject(abortError()), { once: true });
      before.then(resolve);
    });
  } catch (err) {
    done();   // step out of the line so the jobs behind are not held up
    throw err;
  }
  return done;
}

/**
 * Transcribe one stored segment on this device.
 * transcribePiece(pcm, info) resolves the text for one piece; it is the worker in the app and a stand-in in tests.
 * Returns { items, pieces, speechSec }.
 */
export async function transcribeSegmentDevice(seg, { modelInfo, transcribePiece, signal, onPiece } = {}) {
  let pcm;
  try {
    pcm = await decodeTo16k(seg.data);
  } catch (err) {
    throw new UserError('This browser could not read the audio in part of this recording. Try cloud transcription for this one.', { code: 'decode', cause: err });
  }
  const pieces = splitByEnergy(pcm, { sampleRate: SAMPLE_RATE, maxSec: modelInfo.maxPieceSec });
  const items = [];
  let speechSec = 0;
  for (let i = 0; i < pieces.length; i++) {
    if (signal?.aborted) throw abortError();
    const piece = pieces[i];
    // slice() copies, so the piece can be handed over to the worker while the segment stays whole here.
    const slice = pcm.slice(piece.startSample, piece.endSample);
    const text = cleanText(await transcribePiece(slice, { segIdx: seg.idx, start: piece.start, end: piece.end, index: i, total: pieces.length }));
    // Item times come from the piece boundaries: the models give text only.
    if (!isJunkText(text)) items.push({ ...wallRange(seg, piece.start, piece.end), text, speaker: null });
    speechSec += piece.end - piece.start;
    onPiece?.({ done: i + 1, total: pieces.length });
  }
  return { items, pieces, speechSec };
}
