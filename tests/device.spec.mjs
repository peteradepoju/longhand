// On-device transcription with a REAL model. Plain Node script: one line per check, non-zero exit on failure.
//   node tests/device.spec.mjs
// Needs the Moonshine Tiny files under www/models/onnx-community/moonshine-tiny-ONNX/ (see README, "Ship the
// on-device model with the app"). When they are not there the spec says so and exits 0: nothing is faked.
//
// The journey is the real one: record tests/fixtures/meeting.wav through the fake microphone, stop, choose
// "On this device" in the Transcribe panel, and wait. Three rounds on the same recording:
//   1. the model copy shipped with the app: nothing may leave the machine;
//   2. no shipped copy, so the app downloads from huggingface.co. That host is answered here by a stand-in
//      that serves the same real files (with the first-byte Range answers the library asks for), so the
//      download code path and the real model both run, but the real Hugging Face servers are not contacted;
//   3. huggingface.co unreachable: the model must come back out of the browser's own storage.
import { createRequire } from 'node:module';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../scripts/serve.mjs';

// Playwright is installed globally on the build machine; a bare ESM import does not look there, require does.
const { chromium } = createRequire(import.meta.url)('playwright');

const here = dirname(fileURLToPath(import.meta.url));
const MODEL_DIR = join(here, '..', 'www', 'models', 'onnx-community', 'moonshine-tiny-ONNX');
if (!existsSync(join(MODEL_DIR, 'config.json')) || !existsSync(join(MODEL_DIR, 'onnx', 'encoder_model.onnx'))) {
  console.log('skipped - no model under www/models/onnx-community/moonshine-tiny-ONNX/, so on-device transcription was not run');
  process.exit(0);
}

const WAV = join(here, 'fixtures', 'meeting.wav');
const reference = readFileSync(join(here, 'fixtures', 'meeting.txt'), 'utf8');
const RECORD_SECONDS = 43;          // the fixture is 42 s; Chromium then starts it again

let failures = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`ok - ${name}`);
  else { failures++; console.log(`FAIL - ${name}${detail ? ' :: ' + detail : ''}`); }
}
const words = (text) => text.toLowerCase().replace(/[^a-z0-9'\s]/g, ' ').split(/\s+/).filter(Boolean);
/** Share of the reference words that also appear in the transcript, counting repeats. */
function overlap(ref, hyp) {
  const have = new Map();
  for (const w of words(hyp)) have.set(w, (have.get(w) || 0) + 1);
  const refWords = words(ref);
  let hit = 0;
  for (const w of refWords) { const n = have.get(w) || 0; if (n > 0) { hit++; have.set(w, n - 1); } }
  return { share: hit / refWords.length, hit, total: refWords.length };
}

/** Presses Transcribe (or Transcribe again) with "On this device" chosen and waits for the job to end. */
async function transcribeOnDevice(page, again) {
  if (again) {
    await page.waitForSelector('#transcribe-panel .panel-actions button');
    await page.click('#transcribe-panel .panel-actions button');           // "Transcribe again" opens the choices
  }
  await page.locator('#transcribe-panel input[value="device"]').check({ force: true });
  await page.waitForFunction(() => /Moonshine/.test(document.querySelector('#device-note')?.textContent || ''));
  const started = Date.now();
  const messages = new Set();
  await page.click('#transcribe-btn');
  const poll = setInterval(async () => { try { messages.add(await page.innerText('#transcribe-panel .progress-text', { timeout: 500 })); } catch { /* between screens */ } }, 300);
  await page.waitForFunction(() => !document.querySelector('#transcribe-panel progress')
    && (['Transcribed', 'Stopped'].includes(document.querySelector('#transcribe-panel .chip')?.textContent) || !!document.querySelector('#transcribe-panel .inline-error')), null, { timeout: 600000 });
  clearInterval(poll);
  const error = await page.locator('#transcribe-panel .inline-error').count() ? await page.innerText('#transcribe-panel .inline-error') : '';
  return { tookMs: Date.now() - started, messages: [...messages], error };
}
const readState = (page, recId) => page.evaluate(async (id) => {
  const db = await import('/js/core/db.js');
  const stt = await import('/js/stt/index.js');
  const rec = await db.getRecording(id);
  const parts = await db.listTranscriptParts(id);
  const paragraphs = await stt.getParagraphs(id);
  return { rec, items: parts.flatMap((p) => p.items), paragraphs };
}, recId);

const { server, port } = await startServer(0);
const origin = `http://127.0.0.1:${port}`;
const browser = await chromium.launch({ args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${WAV}`] });
const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, permissions: ['microphone'], locale: 'en-US' });
const page = await context.newPage();
const problems = [];
const outside = [];
page.on('console', (m) => { if (m.type() === 'error') problems.push(m.text()); });
page.on('pageerror', (e) => problems.push(e.message));
context.on('request', (r) => { if (new URL(r.url()).hostname !== '127.0.0.1' && !/^(blob|data):/.test(r.url())) { outside.push(r.url()); if (process.env.DEBUG_HUB) console.log('# out', r.method(), r.url(), JSON.stringify(r.headers().range || '')); } });
if (process.env.DEBUG_HUB) context.on('requestfailed', (r) => console.log('# failed', r.method(), r.url(), r.failure()?.errorText));

try {
  await page.goto(`${origin}/`);
  await page.waitForSelector('dialog.dialog-welcome[open]');
  await page.click('#welcome-skip');
  await page.click('#record-btn');
  await page.waitForSelector('#timer', { timeout: 20000 });
  await page.waitForFunction((want) => (document.querySelector('#timer')?.textContent || '0').split(':').reduce((n, p) => n * 60 + Number(p), 0) >= want, RECORD_SECONDS, { timeout: 70000 });
  await page.click('#stop-btn');
  await page.waitForFunction(() => /^#\/recording\/rec_/.test(location.hash), null, { timeout: 20000 });
  const recId = decodeURIComponent((await page.evaluate(() => location.hash)).split('/').pop());
  await page.waitForSelector('#transcribe-btn');

  // ---------- round 1: the copy shipped with the app ----------
  await page.locator('#transcribe-panel input[value="device"]').check({ force: true });
  await page.waitForFunction(() => /Moonshine/.test(document.querySelector('#device-note')?.textContent || ''));
  const note = await page.innerText('#device-note');
  const estimate = await page.innerText('#stt-estimate');
  check('the panel names the model before starting', /Moonshine Tiny/.test(note), note);

  const first = await transcribeOnDevice(page, false);
  check('shipped copy: on-device transcription finishes without an error', !first.error, first.error);
  const state = await readState(page, recId);
  const text = state.paragraphs.map((p) => p.text).join(' ');
  const o = overlap(reference, text);
  const audioSec = state.rec.audioMs / 1000;
  console.log(`# transcript: ${text}`);
  console.log(`# word overlap with meeting.txt: ${(o.share * 100).toFixed(1)}% (${o.hit} of ${o.total} reference words)`);
  console.log(`# ${audioSec.toFixed(1)} s of audio took ${(first.tookMs / 1000).toFixed(1)} s from the Transcribe tap to done, model load included: ${(audioSec / (first.tookMs / 1000)).toFixed(2)}x real time`);
  console.log(`# estimate shown before starting: "${estimate}"; progress lines seen: ${first.messages.slice(0, 6).join(' / ')}`);

  check('shipped copy: the recording is marked as transcribed on this device with Moonshine Tiny', state.rec.transcript.status === 'done' && state.rec.transcript.engine === 'device' && /moonshine-tiny/.test(state.rec.transcript.model || ''), JSON.stringify(state.rec.transcript));
  check('shipped copy: most of the spoken words are in the transcript (70% or more)', o.share >= 0.7, `${(o.share * 100).toFixed(1)}%`);
  check('shipped copy: item times lie inside the recording and run forwards', state.items.length >= 2 && state.items.every((it, i) => it.startWall >= state.rec.createdAt - 500 && it.endWall <= state.rec.endedAt + 500 && (i === 0 || it.startWall >= state.items[i - 1].startWall)), `${state.items.length} items`);
  check('shipped copy: the transcript is on screen with a time on each paragraph', await page.locator('#doc-panel .para').count() === state.paragraphs.length && await page.locator('#doc-panel button.para-time').count() === state.paragraphs.length);
  check('shipped copy: nothing left this machine', outside.length === 0, outside.slice(0, 3).join(' '));

  // ---------- round 2: no shipped copy, download from the (stand-in) hub ----------
  const hub = { served: [], ranges: 0, blocked: false };
  const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-expose-headers': 'content-range, content-length, etag' };
  await context.route(`${origin}/models/**`, (route) => route.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' }));
  await context.route('https://huggingface.co/**', (route) => {
    const req = route.request();
    if (hub.blocked) return route.abort('internetdisconnected');
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { ...CORS, 'access-control-allow-methods': '*' } });
    const m = new URL(req.url()).pathname.match(/^\/onnx-community\/moonshine-tiny-ONNX\/resolve\/main\/(.+)$/);
    const file = m ? join(MODEL_DIR, m[1]) : null;
    if (!file || !existsSync(file)) return route.fulfill({ status: 404, headers: CORS, body: 'Entry not found' });
    const size = statSync(file).size;
    const type = file.endsWith('.json') ? 'application/json' : 'application/octet-stream';
    if (/^bytes=0-0$/.test(req.headers().range || '')) {
      hub.ranges++;
      return route.fulfill({ status: 206, headers: { ...CORS, 'content-type': type, 'content-range': `bytes 0-0/${size}`, 'content-length': '1' }, body: readFileSync(file).subarray(0, 1) });
    }
    hub.served.push(m[1]);
    return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': type, 'content-length': String(size) }, body: readFileSync(file) });
  });
  // Round 1 left its files in the browser's model storage. Empty it, so this round starts like a first visit.
  const emptied = await page.evaluate(async () => { const names = await caches.keys(); const mine = names.filter((n) => !n.startsWith('longhand-')); await Promise.all(mine.map((n) => caches.delete(n))); return mine; });
  if (process.env.DEBUG_HUB) console.log('# emptied', emptied);
  await page.reload();                       // a fresh page has no model in memory
  const second = await transcribeOnDevice(page, true);
  const state2 = await readState(page, recId);
  const o2 = overlap(reference, state2.paragraphs.map((p) => p.text).join(' '));
  console.log(`# download path: ${hub.served.length} files fetched (${hub.served.join(', ')}), ${hub.ranges} size checks, ${(second.tookMs / 1000).toFixed(1)} s; progress lines: ${second.messages.slice(0, 4).join(' / ')}`);
  check('download path: the model is fetched from huggingface.co when the app ships no copy', !second.error && ['config.json', 'preprocessor_config.json', 'tokenizer.json', 'onnx/encoder_model.onnx', 'onnx/decoder_model_merged_quantized.onnx'].every((f) => hub.served.includes(f)), second.error || hub.served.join(', '));
  check('download path: download progress is shown in megabytes', second.messages.some((m) => /Downloading the speech model: \d+ of \d+ MB/.test(m)), second.messages.join(' / '));
  check('download path: the transcript is as good as with the shipped copy', state2.rec.transcript.status === 'done' && Math.abs(o2.share - o.share) < 0.05, `${(o2.share * 100).toFixed(1)}%`);
  check('download path: the only outside host contacted is huggingface.co, and the audio is not sent there', outside.length > 0 && outside.every((u) => new URL(u).hostname === 'huggingface.co'), [...new Set(outside.map((u) => new URL(u).hostname))].join(', '));

  // ---------- round 3: the hub is unreachable, the model must come from the browser's storage ----------
  hub.blocked = true;
  const servedBefore = hub.served.length;
  await page.reload();
  const third = await transcribeOnDevice(page, true);
  const state3 = await readState(page, recId);
  const o3 = overlap(reference, state3.paragraphs.map((p) => p.text).join(' '));
  check('kept model: a later run works with huggingface.co unreachable ("downloaded once")', !third.error && state3.rec.transcript.status === 'done' && hub.served.length === servedBefore && Math.abs(o3.share - o.share) < 0.05, third.error || `${(o3.share * 100).toFixed(1)}%`);
  // A blocked request is logged by the browser as a failed resource; that is expected in round 3 only.
  const real = problems.filter((t) => !/ERR_INTERNET_DISCONNECTED|Failed to load resource/i.test(t));
  check('no console errors', real.length === 0, real.slice(0, 4).join(' | '));
} catch (err) {
  failures++;
  console.log(`FAIL - spec aborted :: ${err?.stack || err}`);
} finally {
  await browser.close();
  server.close();
}

console.log(failures ? `\n${failures} check(s) failed` : '\nall on-device checks passed');
process.exit(failures ? 1 : 0);
