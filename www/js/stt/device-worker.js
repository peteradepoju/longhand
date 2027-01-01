// On-device speech recognition, run in a module Worker so the page stays responsive during long jobs.
// The audio never leaves this device: the model files are downloaded once, cached by the browser, and run here.
//
// Messages in:   { type:'load', id, model:{ id, hfRepo, family } }     { type:'transcribe', id, pcm: Float32Array }
//                { type:'info', id }
// Messages out:  { type:'progress', status, file, loaded, total }       (model download, many per file)
//                { type:'loaded', id, backend:'webgpu'|'wasm', local }  { type:'result', id, text, backend }
//                { type:'info', id, ... }                               { type:'error', id, code, message }
import { pipeline, env } from '../../vendor/transformers/transformers.min.js';

// Everything the runtime needs is shipped with the app. Only the model weights come from Hugging Face.
const ORT_URL = new URL('../../vendor/ort/', import.meta.url).href;
const MODELS_URL = new URL('../../models/', import.meta.url).href;
// transformers.js only checks which files a local copy has when localModelPath is a path. Given a full
// http(s) address it skips that check, concludes the model has no audio front end, and the first piece
// fails with "reading 'feature_extractor'". (Found by running a real model from www/models.)
const MODELS_PATH = new URL(MODELS_URL).pathname;
if (env.backends?.onnx?.wasm) env.backends.onnx.wasm.wasmPaths = ORT_URL;
env.allowRemoteModels = true;
env.useBrowserCache = true;
env.allowLocalModels = false;

let asr = null;            // the loaded pipeline
let model = null;          // { id, hfRepo, family }
let backend = null;        // 'webgpu' | 'wasm'
let gpuProven = false;     // true once WebGPU has produced one result; until then a failure falls back to WASM

async function hasWebGpu() {
  try { return !!(self.navigator?.gpu && await self.navigator.gpu.requestAdapter()); } catch { return false; }
}

/** A copy of the model bundled with the app (www/models/<repo>/) wins over downloading it. */
async function hasLocalCopy(repo) {
  try {
    const res = await fetch(`${MODELS_URL}${repo}/config.json`, { method: 'HEAD' });
    // A service worker may answer any missing path with the app shell, so check it really is JSON.
    return res.ok && /json/i.test(res.headers.get('content-type') || '');
  } catch { return false; }
}

function dtypeFor(family, device) {
  if (device === 'webgpu') return { encoder_model: 'fp32', decoder_model_merged: 'q4' };
  return family === 'whisper' ? 'q8' : { encoder_model: 'fp32', decoder_model_merged: 'q8' };
}

const isNetworkError = (err) => (typeof self.navigator?.onLine === 'boolean' && !self.navigator.onLine)
  || /failed to fetch|networkerror|load failed|network request failed|err_internet|err_network|fetch failed/i.test(String(err?.message || err));
// transformers.js wording for HTTP errors while fetching model files.
const isFileError = (err) => /could not locate file|unauthorized access to file|forbidden access to file|trying to load file|request timeout/i.test(String(err?.message || err));
const isMemoryError = (err) => /out of memory|allocation failed|bad_alloc|array buffer allocation|memory access out of bounds/i.test(String(err?.message || err));

function classify(err) {
  if (isNetworkError(err) || isFileError(err)) return 'model-download';
  if (isMemoryError(err)) return 'out-of-memory';
  return 'failed';
}

async function build(device) {
  return pipeline('automatic-speech-recognition', model.hfRepo, {
    device,
    dtype: dtypeFor(model.family, device),
    progress_callback: (p) => {
      if (p?.status === 'progress' || p?.status === 'done' || p?.status === 'initiate') {
        self.postMessage({ type: 'progress', status: p.status, file: p.file, loaded: p.loaded ?? 0, total: p.total ?? 0 });
      }
    },
  });
}

async function disposeCurrent() {
  try { await asr?.dispose?.(); } catch { /* nothing useful to do */ }
  asr = null; backend = null;
}

async function load(next) {
  if (asr && model?.id === next.id) return { backend, local: !env.allowRemoteModels };
  await disposeCurrent();
  model = next;
  gpuProven = false;

  const local = await hasLocalCopy(model.hfRepo);
  env.allowLocalModels = local;
  env.allowRemoteModels = !local;
  if (local) env.localModelPath = MODELS_PATH;

  const devices = (await hasWebGpu()) ? ['webgpu', 'wasm'] : ['wasm'];
  let lastErr = null;
  for (const device of devices) {
    try {
      asr = await build(device);
      backend = device;
      return { backend, local };
    } catch (err) {
      lastErr = err;
      if (isNetworkError(err)) break;       // no connection: trying the other backend would only fail again
    }
  }
  throw lastErr;
}

async function transcribe(pcm) {
  if (!asr) throw new Error('Model not loaded');
  const seconds = pcm.length / 16000;
  // Whisper: plain text per piece. Moonshine: cap the output length to what the audio could hold, which stops
  // the repeated-phrase loops it can fall into on noise.
  const options = model.family === 'whisper'
    ? { return_timestamps: false }
    : { max_new_tokens: Math.ceil(seconds * 6.5) + 16 };
  let out;
  try {
    out = await asr(pcm, options);
  } catch (err) {
    if (backend !== 'webgpu' || gpuProven) throw err;
    // Graphics drivers vary a lot. If the very first run on WebGPU fails, start again on the slower, safer path.
    await disposeCurrent();
    asr = await build('wasm');
    backend = 'wasm';
    out = await asr(pcm, options);
  }
  if (backend === 'webgpu') gpuProven = true;
  const first = Array.isArray(out) ? out[0] : out;
  return String(first?.text ?? '');
}

// One job at a time: inference is not re-entrant and running two would only thrash memory.
let queue = Promise.resolve();

self.onmessage = (event) => {
  const msg = event.data || {};
  queue = queue.then(async () => {
    try {
      if (msg.type === 'load') {
        const info = await load(msg.model);
        self.postMessage({ type: 'loaded', id: msg.id, ...info });
      } else if (msg.type === 'transcribe') {
        const text = await transcribe(msg.pcm);
        self.postMessage({ type: 'result', id: msg.id, text, backend });
      } else if (msg.type === 'info') {
        self.postMessage({
          type: 'info', id: msg.id, version: env.version, wasmPaths: env.backends?.onnx?.wasm?.wasmPaths ?? null,
          webgpu: await hasWebGpu(), backend, model: model?.id ?? null,
        });
      }
    } catch (err) {
      self.postMessage({ type: 'error', id: msg.id, code: classify(err), message: String(err?.message || err).slice(0, 300) });
    }
  });
};
