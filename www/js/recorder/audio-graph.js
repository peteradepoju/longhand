// Microphone capture and the Web Audio graph:
//
//   mic source --+--> VAD (AudioWorklet, or an AnalyserNode polled on a timer as a fallback)
//                +--> DelayNode (0.6 s) --> MediaStreamAudioDestinationNode --> MediaRecorder (segment-writer.js)
//
// The VAD listens to the live signal while the recorder hears it 0.6 s late. That head start is what lets
// the recorder be resumed after skipped silence without clipping the first syllable.
import { UserError } from '../core/util.js';
import { EnergyVad } from './vad-worklet.js';

export const DELAY_SECONDS = 0.6;
const FALLBACK_POLL_MS = 50;

/** Ask for the microphone. Room recordings need gain control on and the call-oriented filters off. */
export async function openMicrophone() {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new UserError('This browser cannot record audio. Open Longhand in a current version of Chrome, Edge or Safari.');
  }
  try {
    return await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: true },
    });
  } catch (err) {
    throw micError(err);
  }
}

function micError(err) {
  const name = err?.name || '';
  if (name === 'NotAllowedError' || name === 'SecurityError' || name === 'PermissionDeniedError') {
    return new UserError('Longhand does not have permission to use the microphone. Allow the microphone for this site in your browser settings, then try again.', { cause: err, code: 'mic-denied' });
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') {
    return new UserError('No microphone was found. Plug one in or check your sound settings, then try again.', { cause: err, code: 'mic-missing' });
  }
  if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
    return new UserError('The microphone could not be started. Another app may be using it. Close that app, then try again.', { cause: err, code: 'mic-busy' });
  }
  return new UserError('The microphone could not be started. Check your sound settings, then try again.', { cause: err, code: 'mic-failed' });
}

const withTimeout = (promise, ms) => Promise.race([promise, new Promise((resolve) => setTimeout(resolve, ms))]);

export class AudioGraph {
  /** onVad({ rms, speaking }) about 10 times a second; onState(state) when the AudioContext changes state. */
  constructor({ onVad, onState }) {
    this.onVad = onVad;
    this.onState = onState;
    this.ctx = null;
    this.fallback = false;      // true when the worklet could not be used
    this._source = null;
    this._vadInput = null;
    this._worklet = null;
    this._pollTimer = null;
  }

  get delayMs() { return DELAY_SECONDS * 1000; }
  /** The delayed stream that MediaRecorder records. Stays the same object when the microphone is swapped. */
  get recordStream() { return this._dest.stream; }
  get running() { return this.ctx?.state === 'running'; }

  async open(stream, { forceFallback = false } = {}) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) throw new UserError('This browser cannot record audio. Open Longhand in a current version of Chrome, Edge or Safari.');
    const ctx = this.ctx = new Ctx();
    try {
      this._delay = ctx.createDelay(1);
      this._delay.delayTime.value = DELAY_SECONDS;
      this._dest = ctx.createMediaStreamDestination();
      // Mono on purpose: a stereo stream would make the encoder split a tiny bitrate over two channels.
      this._dest.channelCount = 1;
      this._dest.channelCountMode = 'explicit';
      this._delay.connect(this._dest);

      // Some browsers only process nodes that lead to the speakers. A muted path keeps the VAD pulled
      // without playing the microphone back into the room.
      this._mute = ctx.createGain();
      this._mute.gain.value = 0;
      this._mute.connect(ctx.destination);

      await this._setupVad(forceFallback);
      this.attach(stream);
      if (ctx.state !== 'running') await withTimeout(ctx.resume().catch(() => {}), 3000);
      if (ctx.state !== 'running') {
        throw new UserError('The browser did not let Longhand start listening. Tap the record button again.', { code: 'audio-blocked' });
      }
      ctx.onstatechange = () => this.onState?.(ctx.state);
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  async _setupVad(forceFallback) {
    const ctx = this.ctx;
    if (!forceFallback && ctx.audioWorklet && typeof AudioWorkletNode !== 'undefined') {
      try {
        // Resolved against this file, so it works from any page path and inside the native wrapper.
        await ctx.audioWorklet.addModule(new URL('./vad-worklet.js', import.meta.url).href);
        const node = new AudioWorkletNode(ctx, 'longhand-vad', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
        node.port.onmessage = (e) => this.onVad?.(e.data);
        node.connect(this._mute);
        this._worklet = node;
        this._vadInput = node;
        return;
      } catch (err) {
        console.warn('[recorder] audio worklet unavailable, using the fallback meter', err);
      }
    }
    // Fallback: measure energy from an AnalyserNode on a timer. Less exact (timers are slowed down in
    // background tabs), so the recorder does not skip silence while hidden in this mode.
    this.fallback = true;
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 1024;
    analyser.connect(this._mute);
    this._vadInput = analyser;
    const buf = new Float32Array(analyser.fftSize);
    const vad = new EnergyVad();
    let last = performance.now(), polls = 0, peak = 0;
    this._pollTimer = setInterval(() => {
      if (ctx.state !== 'running') return;
      const now = performance.now();
      analyser.getFloatTimeDomainData(buf);
      let s = 0;
      for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
      const rms = Math.sqrt(s / buf.length);
      const was = vad.speaking;
      const speaking = vad.push(rms, Math.min(1000, now - last));
      last = now;
      peak = Math.max(peak, rms);
      if (++polls >= 2 || speaking !== was) {
        this.onVad?.({ rms: peak, speaking });
        polls = 0; peak = 0;
      }
    }, FALLBACK_POLL_MS);
  }

  /** Connect a microphone stream, replacing the previous one (used when the mic is reopened after a loss). */
  attach(stream) {
    if (this._source) { try { this._source.disconnect(); } catch {} }
    this._source = this.ctx.createMediaStreamSource(stream);
    this._source.connect(this._delay);
    this._source.connect(this._vadInput);
  }

  /** Try to get a suspended or interrupted context running again. Resolves true when it is running. */
  async resume() {
    const ctx = this.ctx;
    if (!ctx || ctx.state === 'closed') return false;
    if (ctx.state !== 'running') await withTimeout(ctx.resume().catch(() => {}), 3000);
    return ctx.state === 'running';
  }

  /** True when the engine's clock really moves. A context can report 'running' and still be stuck after a long sleep. */
  async advancing() {
    const ctx = this.ctx;
    if (!ctx || ctx.state !== 'running') return false;
    const before = ctx.currentTime;
    await new Promise((resolve) => setTimeout(resolve, 120));
    return this.ctx === ctx && ctx.currentTime > before;
  }

  async close() {
    const ctx = this.ctx;
    this.ctx = null;
    if (this._pollTimer) { clearInterval(this._pollTimer); this._pollTimer = null; }
    if (!ctx) return;
    ctx.onstatechange = null;
    try { this._worklet?.port.postMessage('stop'); } catch {}
    if (this._worklet) this._worklet.port.onmessage = null;
    try { this._source?.disconnect(); } catch {}
    try { if (ctx.state !== 'closed') await ctx.close(); } catch {}
  }
}
