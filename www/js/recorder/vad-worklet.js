// Voice activity detection by energy. This one file is loaded two ways:
//   1. as an AudioWorklet module (audio thread), where it registers the 'longhand-vad' processor;
//   2. as a normal ES module on the main thread, which only uses the exported EnergyVad class for the
//      fallback meter (when the worklet cannot be loaded).
// It must not import anything: module imports inside worklets are not reliable on every browser.

/**
 * Energy VAD with an adaptive noise floor.
 * The floor follows the quietest recent frames: it drops quickly when a quieter frame arrives and creeps
 * up slowly otherwise, so a room that gets noisier is still treated as background after a while.
 * Speech is a frame louder than max(floor * ratio, minThreshold), held for a short hangover so the gaps
 * between words do not count as silence.
 */
export class EnergyVad {
  constructor({ ratio = 3, minThreshold = 0.008, hangoverMs = 300, onsetMs = 40, floorCap = 0.02 } = {}) {
    this.ratio = ratio;
    this.minThreshold = minThreshold;
    this.hangoverMs = hangoverMs;
    this.onsetMs = onsetMs;          // a click shorter than this does not count as speech
    this.floorCap = floorCap;        // the floor never rises far enough to shut out ordinary speech
    this.floor = 0.002;
    this.speaking = false;
    this._loudMs = 0;
    this._hangMs = 0;
  }

  /** Feed the RMS (0..1) of one frame lasting frameMs. Returns true while speech is present. */
  push(rms, frameMs) {
    if (rms < this.floor) {
      this.floor += (rms - this.floor) * 0.3;
    } else {
      // Doubles about every 10 s of uninterrupted sound. Speech dips to the floor between words far more
      // often than that, so only steady background noise can pull the floor up.
      this.floor = Math.min(this.floorCap, Math.max(this.floor, 1e-4) * 2 ** (frameMs / 10000));
    }
    const loud = rms > Math.max(this.floor * this.ratio, this.minThreshold);
    if (loud) {
      this._loudMs += frameMs;
      if (this._hangMs > 0 || this._loudMs >= this.onsetMs) this._hangMs = this.hangoverMs;
    } else {
      this._loudMs = 0;
      this._hangMs = Math.max(0, this._hangMs - frameMs);
    }
    this.speaking = this._hangMs > 0;
    return this.speaking;
  }
}

if (typeof AudioWorkletProcessor !== 'undefined' && typeof registerProcessor === 'function') {
  const FRAME_SECONDS = 0.02;     // VAD frame
  const FRAMES_PER_REPORT = 5;    // one 'level' message every 100 ms

  class VadProcessor extends AudioWorkletProcessor {
    constructor() {
      super();
      this.vad = new EnergyVad();
      this.frameLen = Math.max(128, Math.round(sampleRate * FRAME_SECONDS));
      this.sum = 0; this.count = 0;            // current VAD frame
      this.repSum = 0; this.repCount = 0;      // current report window
      this.frames = 0;
      this.lastSpeaking = false;
      this.alive = true;
      this.port.onmessage = (e) => { if (e.data === 'stop') this.alive = false; };
    }

    process(inputs) {
      const ch = inputs[0] && inputs[0][0];
      // No channel means the source is disconnected or silent. Keep counting time anyway: the main thread
      // uses the steady stream of reports to know the audio thread is alive.
      const len = ch ? ch.length : 128;
      if (ch) {
        let s = 0;
        for (let i = 0; i < len; i++) s += ch[i] * ch[i];
        this.sum += s;
      }
      this.count += len;
      if (this.count >= this.frameLen) {
        const speaking = this.vad.push(Math.sqrt(this.sum / this.count), (this.count / sampleRate) * 1000);
        this.repSum += this.sum; this.repCount += this.count;
        this.sum = 0; this.count = 0;
        this.frames++;
        // Report on a steady beat, and at once when speech starts or stops so the recorder reacts fast.
        if (this.frames >= FRAMES_PER_REPORT || speaking !== this.lastSpeaking) {
          this.port.postMessage({ rms: Math.sqrt(this.repSum / this.repCount), speaking });
          this.repSum = 0; this.repCount = 0; this.frames = 0;
          this.lastSpeaking = speaking;
        }
      }
      return this.alive;
    }
  }

  registerProcessor('longhand-vad', VadProcessor);
}
