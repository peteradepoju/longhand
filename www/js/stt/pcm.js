// Audio preparation for the on-device engine: decode one stored segment to 16 kHz mono PCM, then cut it into
// pieces a speech model can take in one go. Runs on the main thread (Web Audio decoding is not available in
// workers) and only ever holds one segment, which is a few minutes of audio.

export const SAMPLE_RATE = 16000;

/** Decode a compressed segment (WebM/Opus, MP4, AAC...) to a mono Float32Array at 16 kHz. */
export async function decodeTo16k(arrayBuffer) {
  const Ctx = globalThis.OfflineAudioContext || globalThis.webkitOfflineAudioContext;
  if (!Ctx) throw new Error('This browser cannot decode audio.');
  let ctx, rate = SAMPLE_RATE;
  try {
    ctx = new Ctx(1, 1, SAMPLE_RATE);      // the decoder resamples to the context's rate for us
  } catch {
    rate = 48000;                          // some older browsers refuse low sample rates
    ctx = new Ctx(1, 1, rate);
  }
  // decodeAudioData takes ownership of the buffer it is given, so hand it a copy and keep the stored bytes intact.
  const copy = arrayBuffer.slice(0);
  const audio = await new Promise((resolve, reject) => {
    const p = ctx.decodeAudioData(copy, resolve, reject);   // callback form for old Safari, promise form elsewhere
    if (p && typeof p.then === 'function') p.then(resolve, reject);
  });

  let mono = audio.getChannelData(0);
  if (audio.numberOfChannels > 1) {
    mono = new Float32Array(audio.length);
    for (let c = 0; c < audio.numberOfChannels; c++) {
      const ch = audio.getChannelData(c);
      for (let i = 0; i < ch.length; i++) mono[i] += ch[i] / audio.numberOfChannels;
    }
  }
  return audio.sampleRate === SAMPLE_RATE ? mono : downsample(mono, audio.sampleRate, SAMPLE_RATE);
}

/** Plain averaging downsampler. Only used on the fallback path above; speech models are forgiving here. */
export function downsample(input, fromRate, toRate) {
  if (fromRate === toRate) return input;
  const ratio = fromRate / toRate;
  const out = new Float32Array(Math.floor(input.length / ratio));
  for (let i = 0; i < out.length; i++) {
    const a = Math.floor(i * ratio), b = Math.min(input.length, Math.max(a + 1, Math.floor((i + 1) * ratio)));
    let sum = 0;
    for (let j = a; j < b; j++) sum += input[j];
    out[i] = sum / (b - a);
  }
  return out;
}

const FRAME_SEC = 0.02;          // energy is measured in 20 ms frames
const PAD_BEFORE_SEC = 0.2;      // keep a little audio before speech so word onsets are not clipped
const PAD_AFTER_SEC = 0.3;       // and a little after, for trailing consonants
const JOIN_GAP_SEC = 1.2;        // pauses shorter than this stay inside a piece (natural breathing space)
const MIN_SPEECH_SEC = 0.1;      // anything shorter is a click or a bump, not a word
const MIN_PIECE_SEC = 0.4;
const ABS_FLOOR = 0.0015;        // below this a frame is silence on any microphone

/**
 * Energy-gate splitter. Returns the stretches of speech as pieces of at most maxSec seconds:
 *   [{ start, end, startSample, endSample }]   (seconds and sample offsets into pcm)
 * Silence between pieces is skipped altogether, which is most of the saving on an all-day recording.
 * A stretch of unbroken speech longer than maxSec is cut at its quietest recent frame, so cuts land between
 * words rather than inside them.
 */
export function splitByEnergy(pcm, { sampleRate = SAMPLE_RATE, maxSec = 20 } = {}) {
  const frameLen = Math.round(sampleRate * FRAME_SEC);
  const n = Math.floor(pcm.length / frameLen);
  if (n < 1) return [];

  const rms = new Float32Array(n);
  for (let f = 0; f < n; f++) {
    let sum = 0;
    const off = f * frameLen;
    for (let i = 0; i < frameLen; i++) { const v = pcm[off + i]; sum += v * v; }
    rms[f] = Math.sqrt(sum / frameLen);
  }

  // Threshold from the noise floor of this segment: well above its quietest frames. It is deliberately not
  // tied to the loudest frames: someone far from the microphone (a question from the back of the room) can be
  // 30 dB quieter than the main speaker and still be clear speech. Sending a quiet stretch to the model only
  // costs time; gating it away loses words.
  const sorted = Float32Array.from(rms).sort();
  const noise = sorted[Math.floor(n * 0.1)];
  const loud = sorted[Math.min(n - 1, Math.floor(n * 0.99))];
  if (loud < ABS_FLOOR) return [];                       // nothing but silence
  let threshold = Math.max(ABS_FLOOR, noise * 2.5);
  // Someone talking without a single pause makes even the "quiet" frames loud. Do not gate real speech away.
  if (threshold > loud * 0.5) threshold = loud * 0.5;

  // Runs of speech frames, ignoring blips, padded a little on each side.
  const padBefore = Math.round(PAD_BEFORE_SEC / FRAME_SEC), padAfter = Math.round(PAD_AFTER_SEC / FRAME_SEC);
  const minSpeech = Math.round(MIN_SPEECH_SEC / FRAME_SEC);
  const runs = [];
  let runStart = -1;
  for (let f = 0; f <= n; f++) {
    const speech = f < n && rms[f] > threshold;
    if (speech && runStart < 0) runStart = f;
    if (!speech && runStart >= 0) {
      if (f - runStart >= minSpeech) {
        const s = Math.max(0, runStart - padBefore), e = Math.min(n, f + padAfter);
        const prev = runs[runs.length - 1];
        if (prev && s <= prev.e) prev.e = Math.max(prev.e, e); else runs.push({ s, e });
      }
      runStart = -1;
    }
  }
  if (!runs.length) return [];

  const maxFrames = Math.max(1, Math.floor(maxSec / FRAME_SEC));
  const joinGap = Math.round(JOIN_GAP_SEC / FRAME_SEC);

  // Quietest frame (smoothed over 100 ms) in the second half of the allowed window.
  const quietestCut = (from) => {
    const lo = from + Math.floor(maxFrames * 0.5), hi = from + maxFrames;
    let best = hi, bestVal = Infinity;
    for (let f = lo; f < hi; f++) {
      let v = 0;
      for (let k = -2; k <= 2; k++) v += rms[Math.min(n - 1, Math.max(0, f + k))];
      if (v < bestVal) { bestVal = v; best = f; }
    }
    return best;
  };

  // Join runs separated by short pauses, never letting a piece pass the limit.
  const frames = [];
  let cur = null;
  const push = (s, e) => {
    while (e - s > maxFrames) { const cut = quietestCut(s); frames.push({ s, e: cut }); s = cut; }
    frames.push({ s, e });
  };
  for (const r of runs) {
    if (cur && r.s - cur.e <= joinGap && r.e - cur.s <= maxFrames) { cur.e = r.e; continue; }
    if (cur) push(cur.s, cur.e);
    cur = { s: r.s, e: r.e };
  }
  if (cur) push(cur.s, cur.e);

  const minFrames = Math.round(MIN_PIECE_SEC / FRAME_SEC);
  return frames.map(({ s, e }) => {
    if (e - s < minFrames) { e = Math.min(n, s + minFrames); s = Math.max(0, e - minFrames); }   // models dislike slivers
    const startSample = s * frameLen, endSample = Math.min(pcm.length, e * frameLen);
    return { start: startSample / sampleRate, end: endSample / sampleRate, startSample, endSample };
  });
}
