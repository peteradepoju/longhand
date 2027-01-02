// Transcription module spec. Plain Node script: prints one line per check, exits non-zero on any failure.
//   node tests/stt.spec.mjs
// Cloud providers and the Hugging Face model host are not reachable from the test machine, so every cloud call
// is answered by a page.route mock and the on-device model is replaced by a stand-in. See the report for what
// that leaves untested.
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../scripts/serve.mjs';

// Playwright is installed globally on the build machine; a bare ESM import does not look there, require does.
const { chromium } = createRequire(import.meta.url)('playwright');

const here = dirname(fileURLToPath(import.meta.url));
const WAV = join(here, 'fixtures', 'meeting.wav');
const RECORD_MS = 12000;

let failures = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`ok - ${name}`);
  else { failures++; console.log(`FAIL - ${name}${detail ? ' :: ' + detail : ''}`); }
}
const near = (a, b, tol) => Math.abs(a - b) <= tol;

// ---------- multipart parsing for the mocks ----------
function parseMultipart(request) {
  const buf = request.postDataBuffer();
  const ct = request.headers()['content-type'] || '';
  const boundary = /boundary=(.+)$/.exec(ct)?.[1];
  const fields = {};
  if (!buf || !boundary) return fields;
  for (const part of buf.toString('latin1').split('--' + boundary)) {
    const m = /name="([^"]+)"(?:; filename="([^"]*)")?/.exec(part);
    if (!m) continue;
    const body = part.slice(part.indexOf('\r\n\r\n') + 4, part.lastIndexOf('\r\n'));
    if (m[2] !== undefined) fields[m[1]] = { filename: m[2], size: body.length, type: /Content-Type: ([^\r\n]+)/i.exec(part)?.[1] || '' };
    else fields[m[1]] = Buffer.from(body, 'latin1').toString('utf8');
  }
  return fields;
}

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
const json = (route, status, body, headers = {}) => route.fulfill({ status, headers: { ...CORS, 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

// Realistic Groq verbose_json for segment n (0 or 1). Includes two lines that must be filtered out.
function groqResponse(n) {
  const seg = (id, start, end, text, extra = {}) => ({ id, seek: 0, start, end, text, tokens: [], temperature: 0, avg_logprob: -0.21, compression_ratio: 1.4, no_speech_prob: 0.01, ...extra });
  const segments = n === 0
    ? [
      seg(0, 1.0, 4.5, ' Good morning everyone, thanks for joining the quarterly planning meeting.'),
      seg(1, 7.0, 10.0, " Let's start with the launch timeline."),
      seg(2, 10.4, 11.6, ' Thank you for watching.'),                                        // silence hallucination
      seg(3, 11.6, 11.9, ' portal portal', { no_speech_prob: 0.93, avg_logprob: -1.6 }),     // flagged as non-speech
    ]
    : [
      seg(0, 0.4, 5.2, ' The second topic is the budget.'),
      seg(1, 5.2, 11.0, ' Sarah will update the forecast by Friday.'),
      seg(2, 11.2, 11.5, ' you'),
    ];
  return { task: 'transcribe', language: 'english', duration: 12, text: segments.map((s) => s.text).join(''), segments, x_groq: { id: 'req_mock' } };
}

const KEY = { groq: 'gsk_TESTSECRETgroq123', openai: 'sk-TESTSECRETopenai456', gemini: 'AIzaTESTSECRETgemini789', elevenlabs: 'xi_TESTSECRETeleven000', custom: 'custom_TESTSECRET111' };

const { server, port } = await startServer(0);
const browser = await chromium.launch({
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${WAV}`],
});
const origin = `http://127.0.0.1:${port}`;

try {
  const context = await browser.newContext();
  await context.grantPermissions(['microphone'], { origin }).catch(() => {});
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));

  // A bare page on the app's origin: this spec must not depend on the UI module's index.html.
  await context.route('**/__stt_test.html', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>stt spec</title>' }));

  // ----- mocks. `mock` is swapped per test; `calls` records what the app sent. -----
  let calls = [];
  let mock = { groq: null, openai: null, gemini: null, elevenlabs: null, custom: null };
  const record = (request, provider) => {
    const isForm = /multipart\/form-data/.test(request.headers()['content-type'] || '');
    const call = { provider, url: request.url(), method: request.method(), headers: request.headers(), fields: isForm ? parseMultipart(request) : null, body: isForm ? null : request.postData() };
    calls.push(call);
    return call;
  };
  const handler = (provider) => async (route) => {
    const request = route.request();
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    const call = record(request, provider);
    if (!mock[provider]) return json(route, 500, { error: { message: 'no mock set' } });
    return mock[provider](route, call, calls.filter((c) => c.provider === provider).length - 1);
  };
  await context.route('https://api.groq.com/**', handler('groq'));
  await context.route('https://api.openai.com/**', handler('openai'));
  await context.route('https://generativelanguage.googleapis.com/**', handler('gemini'));
  await context.route('https://api.elevenlabs.io/**', handler('elevenlabs'));
  await context.route('https://stt.example.test/**', handler('custom'));
  // The model host is blocked outright, as it would be offline.
  const hfRequests = [];
  // This spec is about an app that ships no model copy. When www/models exists (see README) the worker would
  // use it and never ask the model host, so that folder is hidden here. tests/device.spec.mjs covers it.
  await context.route('**/models/onnx-community/**', (route) => route.fulfill({ status: 404, contentType: 'text/plain', body: 'not found' }));
  for (const pattern of ['https://huggingface.co/**', 'https://*.huggingface.co/**', 'https://*.hf.co/**']) {
    await context.route(pattern, (route) => { hfRequests.push(route.request().url()); return route.abort('internetdisconnected'); });
  }

  await page.goto(`${origin}/__stt_test.html`);

  // ----- build a recording straight in IndexedDB from two real MediaRecorder runs -----
  const made = await page.evaluate(async (recordMs) => {
    const db = await import('/js/core/db.js');
    const settings = await import('/js/core/settings.js');
    await settings.loadSettings();
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: true } });
    const mime = 'audio/webm;codecs=opus';
    const recordOnce = () => new Promise((resolve, reject) => {
      const mr = new MediaRecorder(stream, { mimeType: mime, audioBitsPerSecond: 12000 });
      const blobs = [];
      let startedAt = 0;
      mr.ondataavailable = (e) => { if (e.data.size) blobs.push(e.data); };
      mr.onerror = (e) => reject(e.error || new Error('recorder error'));
      mr.onstart = () => { startedAt = Date.now(); setTimeout(() => mr.stop(), recordMs); };
      mr.onstop = async () => resolve({ data: await new Blob(blobs).arrayBuffer(), startedAt, audioMs: Date.now() - startedAt });
      mr.start();
    });
    const a = await recordOnce();
    const b = await recordOnce();
    stream.getTracks().forEach((t) => t.stop());

    const recId = 'rec_stt_spec';
    const GAP = 60000;   // pretend a minute of silence was skipped 6 s into the first segment
    const seg0 = {
      recId, idx: 0, startWall: a.startedAt, endWall: a.startedAt + a.audioMs + GAP, audioMs: a.audioMs, bytes: a.data.byteLength, mime,
      timeline: [{ t: 0, wall: a.startedAt }, { t: 6, wall: a.startedAt + 6000 + GAP }], truncated: false, data: a.data,
    };
    const start1 = seg0.endWall;
    const seg1 = {
      recId, idx: 1, startWall: start1, endWall: start1 + b.audioMs, audioMs: b.audioMs, bytes: b.data.byteLength, mime,
      timeline: [{ t: 0, wall: start1 }], truncated: false, data: b.data,
    };
    await db.putRecording({
      id: recId, title: 'Planning meeting', kind: 'meeting', mode: 'session', createdAt: a.startedAt, endedAt: seg1.endWall, status: 'done',
      elapsedMs: seg1.endWall - a.startedAt, audioMs: a.audioMs + b.audioMs, bytes: seg0.bytes + seg1.bytes, mime, bitrate: 12000,
      skipSilence: true, segmentCount: 2, gaps: [], heartbeatAt: seg1.endWall, source: 'web',
      transcript: { status: 'none', engine: null, provider: null, model: null, segmentsDone: 0, updatedAt: 0, error: null },
      notes: { status: 'none', backend: null, model: null, updatedAt: 0, error: null },
    });
    await db.putSegment(seg0);
    await db.putSegment(seg1);
    return { recId, GAP, t0: seg0.startWall, t1: seg1.startWall, audioMs: [a.audioMs, b.audioMs], bytes: [seg0.bytes, seg1.bytes] };
  }, RECORD_MS);
  const { recId, GAP, t0, t1 } = made;
  check('fixture: two real segments recorded and stored', made.bytes[0] > 5000 && made.bytes[1] > 5000 && near(made.audioMs[0], RECORD_MS, 1500),
    JSON.stringify(made));

  // Runs a transcription job in the page and returns a plain summary.
  const runJob = (opts, extra = {}) => page.evaluate(async ({ recId, opts, extra }) => {
    const stt = await import('/js/stt/index.js');
    const db = await import('/js/core/db.js');
    const settings = await import('/js/core/settings.js');
    const { bus } = await import('/js/core/events.js');
    for (const [k, v] of Object.entries(extra.settings || {})) await settings.setSetting(k, v);
    const progress = [];
    let events = 0;
    const off = bus.on('transcript-changed', (e) => { if (e.recId === recId) events++; });
    const ctl = new AbortController();
    const jobOpts = { ...opts, signal: ctl.signal, onProgress: (p) => { progress.push(p); if (extra.abortWhenDone != null && p.phase === 'transcribing' && p.done >= extra.abortWhenDone) ctl.abort(); } };
    const fake = [];
    if (extra.fakeDevice) {
      jobOpts._test = { ...(jobOpts._test || {}), transcribePiece: async (pcm, info) => {
        fake.push({ isF32: pcm instanceof Float32Array, length: pcm.length, ...info });
        if (info.segIdx === 1 && info.index === 0) return ' Thank you for watching. ';     // must be filtered
        return ` Piece ${info.segIdx}-${info.index} spoke here.`;
      } };
    }
    let result = null, error = null;
    try { result = await stt.transcribeRecording(recId, jobOpts); }
    catch (err) { error = { name: err.name, message: err.message, code: err.code ?? null }; }
    off();
    const rec = await db.getRecording(recId);
    const parts = await db.listTranscriptParts(recId);
    return { result, error, progress, events, transcript: rec.transcript, parts, fake, paragraphs: await stt.getParagraphs(recId), running: stt.isTranscribing(recId) };
  }, { recId, opts, extra });

  // ===== (1) cloud: groq =====
  mock.groq = (route, call, n) => json(route, 200, groqResponse(call.fields.file?.filename === 'segment-0002.webm' ? 1 : 0));
  calls = [];
  let r = await runJob({ engine: 'cloud', provider: 'groq' }, { settings: { key_groq: KEY.groq, glossary: 'Sarah Okafor, Longhand' } });
  let up = calls.filter((c) => c.method === 'POST');
  check('groq: job resolves done', r.error === null && r.result?.status === 'done', JSON.stringify(r.error));
  check('groq: one upload per segment to the transcription endpoint', up.length === 2 && up.every((c) => c.url === 'https://api.groq.com/openai/v1/audio/transcriptions'), up.map((c) => c.url).join(' '));
  check('groq: Authorization header carries the key', up.every((c) => c.headers.authorization === `Bearer ${KEY.groq}`));
  check('groq: key never appears in a URL', calls.every((c) => !c.url.includes(KEY.groq)));
  const f0 = up[0]?.fields || {}, f1 = up[1]?.fields || {};
  check('groq: form fields match the contract', f0.model === 'whisper-large-v3-turbo' && f0.language === 'en' && f0.temperature === '0'
    && f0.response_format === 'verbose_json' && f0['timestamp_granularities[]'] === 'segment', JSON.stringify({ ...f0, file: undefined }));
  check('groq: each upload is the stored segment file', f0.file?.filename === 'segment-0001.webm' && f0.file.size === made.bytes[0]
    && f1.file?.filename === 'segment-0002.webm' && f1.file.size === made.bytes[1] && /audio\/webm/.test(f0.file.type), JSON.stringify([f0.file, f1.file, made.bytes]));
  check('groq: first prompt is the glossary only', f0.prompt === 'Sarah Okafor, Longhand.', f0.prompt);
  check('groq: second prompt carries the previous segment text', /^Sarah Okafor, Longhand\. /.test(f1.prompt || '') && (f1.prompt || '').endsWith("Let's start with the launch timeline."), f1.prompt);
  check('groq: a part is written for both segments', r.parts.length === 2 && r.parts[0].segIdx === 0 && r.parts[1].segIdx === 1
    && r.parts.every((p) => p.engine === 'cloud' && p.provider === 'groq' && p.model === 'whisper-large-v3-turbo' && p.at > 0));
  const i0 = r.parts[0]?.items || [], i1 = r.parts[1]?.items || [];
  check('groq: hallucinated and no-speech lines are dropped', i0.length === 2 && i1.length === 2 && ![...i0, ...i1].some((i) => /watching|portal|^you$/i.test(i.text)),
    JSON.stringify([...i0, ...i1].map((i) => i.text)));
  check('groq: times before the skipped silence map straight to wall clock', i0[0]?.startWall === t0 + 1000 && near(i0[0]?.endWall, t0 + 4500, 2), JSON.stringify(i0[0]) + ' t0=' + t0);
  check('groq: times after the skipped silence use the second timeline entry', i0[1]?.startWall === t0 + 7000 + GAP && near(i0[1]?.endWall, t0 + 10000 + GAP, 2), JSON.stringify(i0[1]));
  check('groq: second segment times start from its own wall clock', i1[0]?.startWall === t1 + 400 && near(i1[1]?.endWall, t1 + 11000, 2) && i1[0].text === 'The second topic is the budget.', JSON.stringify(i1));
  check('groq: recording transcript state is done', r.transcript.status === 'done' && r.transcript.segmentsDone === 2 && r.transcript.engine === 'cloud'
    && r.transcript.provider === 'groq' && r.transcript.model === 'whisper-large-v3-turbo' && r.transcript.error === null, JSON.stringify(r.transcript));
  const lastP = r.progress[r.progress.length - 1];
  check('groq: progress reported and transcript-changed emitted', lastP?.fraction === 1 && lastP.total === 2 && r.progress.every((p) => p.phase === 'transcribing' && typeof p.message === 'string') && r.events >= 3,
    JSON.stringify({ lastP, events: r.events }));
  // Three paragraphs: the minute of skipped silence splits the first segment, and the 2.4 s pause between the
  // last line of segment 1 and the first line of segment 2 splits again.
  check('groq: getParagraphs splits on pauses and joins lines inside a segment', r.paragraphs.length === 3 && r.paragraphs.map((p) => p.id).join() === 'P0001,P0002,P0003'
    && r.paragraphs[1].text === "Let's start with the launch timeline." && r.paragraphs[1].startWall === t0 + 7000 + GAP
    && r.paragraphs[2].text === 'The second topic is the budget. Sarah will update the forecast by Friday.' && r.paragraphs[2].startWall === t1 + 400, JSON.stringify(r.paragraphs));

  // a finished transcript is not uploaded again
  calls = [];
  r = await runJob({ engine: 'cloud', provider: 'groq' });
  check('resume: nothing is uploaded when every segment has a part', calls.length === 0 && r.result?.status === 'done');

  // ===== (2) resume after a cancel =====
  calls = [];
  r = await runJob({ engine: 'cloud', provider: 'groq', redo: true }, { abortWhenDone: 1 });
  check('cancel: rejects with AbortError', r.error?.name === 'AbortError', JSON.stringify(r.error));
  check('cancel: status is partial with the first segment kept', r.transcript.status === 'partial' && r.transcript.segmentsDone === 1 && r.parts.length === 1 && r.parts[0].segIdx === 0 && !r.running,
    JSON.stringify(r.transcript));
  calls = [];
  r = await runJob({ engine: 'cloud', provider: 'groq' });
  up = calls.filter((c) => c.method === 'POST');
  check('resume: only the missing segment is uploaded', up.length === 1 && up[0].fields.file?.filename === 'segment-0002.webm', up.map((c) => c.fields.file?.filename).join(','));
  check('resume: the resumed upload still gets the previous text as prompt', (up[0]?.fields.prompt || '').endsWith("Let's start with the launch timeline."), up[0]?.fields.prompt);
  check('resume: finishes done with both parts', r.error === null && r.transcript.status === 'done' && r.transcript.segmentsDone === 2 && r.parts.length === 2, JSON.stringify(r.transcript));

  // a second call while a job is running is refused, and does not disturb the first
  mock.groq = async (route, call) => { await new Promise((res) => setTimeout(res, 300)); return json(route, 200, groqResponse(call.fields.file?.filename === 'segment-0002.webm' ? 1 : 0)); };
  const twice = await page.evaluate(async (recId) => {
    const stt = await import('/js/stt/index.js');
    const first = stt.transcribeRecording(recId, { engine: 'cloud', provider: 'groq', redo: true });
    await new Promise((res) => setTimeout(res, 100));
    const during = stt.isTranscribing(recId);
    let second = null;
    try { await stt.transcribeRecording(recId, { engine: 'cloud', provider: 'groq' }); } catch (err) { second = { name: err.name, code: err.code, message: err.message }; }
    const done = await first;
    return { during, second, done, after: stt.isTranscribing(recId) };
  }, recId);
  check('busy: a second job on the same recording is refused while the first finishes', twice.during === true && twice.second?.name === 'UserError' && twice.second.code === 'busy'
    && twice.done?.status === 'done' && twice.after === false, JSON.stringify(twice));

  // ===== (3) errors =====
  mock.groq = (route) => json(route, 401, { error: { message: `Invalid API Key ${KEY.groq}`, type: 'invalid_request_error', code: 'invalid_api_key' } });
  calls = [];
  r = await runJob({ engine: 'cloud', provider: 'groq', redo: true });
  check('401: rejects with the UserError wording', r.error?.name === 'UserError' && /^That key was not accepted\./.test(r.error.message) && !r.error.message.includes(KEY.groq), JSON.stringify(r.error));
  check('401: status is error with the same plain message', r.transcript.status === 'error' && r.transcript.error === r.error?.message && r.parts.length === 0, JSON.stringify(r.transcript));
  check('401: not retried and the second upload never starts', calls.filter((c) => c.method === 'POST').length === 1, String(calls.length));

  mock.groq = (route, call, n) => (n === 0 ? json(route, 503, { error: { message: 'Service unavailable' } }) : json(route, 200, groqResponse(call.fields.file?.filename === 'segment-0002.webm' ? 1 : 0)));
  calls = [];
  r = await runJob({ engine: 'cloud', provider: 'groq', _test: { retryBaseMs: 30 } });
  check('503: retried, then the job completes', r.error === null && r.transcript.status === 'done' && r.parts.length === 2 && calls.filter((c) => c.method === 'POST').length === 3, JSON.stringify([r.error, calls.length]));

  mock.groq = (route) => json(route, 429, { error: { message: 'Rate limit reached', type: 'tokens', code: 'rate_limit_exceeded' } });
  calls = [];
  r = await runJob({ engine: 'cloud', provider: 'groq', redo: true, _test: { retryBaseMs: 20 } });
  check('429: rate limit or out of credit wording after retries', r.error?.name === 'UserError' && /rate limit or run out of credit/.test(r.error.message) && calls.length === 4 && r.transcript.status === 'error', JSON.stringify([r.error, calls.length]));

  mock.groq = (route) => route.abort('internetdisconnected');
  calls = [];
  r = await runJob({ engine: 'cloud', provider: 'groq', redo: true, _test: { retryBaseMs: 20 } });
  check('offline: "No connection" wording', r.error?.name === 'UserError' && /^No connection\./.test(r.error.message) && r.transcript.status === 'error', JSON.stringify(r.error));

  r = await runJob({ engine: 'cloud', provider: 'openai' }, { settings: { key_openai: '' } });
  check('no key: plain message and the stored status is left alone', r.error?.code === 'no-key' && /Add your OpenAI key in Settings/.test(r.error.message) && r.transcript.status === 'error' && /No connection/.test(r.transcript.error), JSON.stringify([r.error, r.transcript]));

  // ===== (4) other providers =====
  // gemini
  mock.gemini = (route, call, n) => {
    const rows = n === 0
      ? [{ start: 0.8, end: 4.4, text: 'Good morning everyone, thanks for joining.' }, { start: '00:07.2', end: '00:10.1', text: "Let's start with the launch timeline." }]
      : [{ start: 0.5, end: 5, text: 'The second topic is the budget.' }, { start: 5.5, end: 11, text: 'Sarah will update the forecast by Friday.' }];
    return json(route, 200, { candidates: [{ content: { role: 'model', parts: [{ text: '```json\n' + JSON.stringify(rows) + '\n```' }] }, finishReason: 'STOP', index: 0 }], usageMetadata: { promptTokenCount: 400, candidatesTokenCount: 80 } });
  };
  calls = [];
  r = await runJob({ engine: 'cloud', provider: 'gemini', redo: true }, { settings: { key_gemini: KEY.gemini } });
  up = calls.filter((c) => c.method === 'POST');
  let body = up[0] ? JSON.parse(up[0].body) : {};
  let audioPart = body.contents?.[0]?.parts?.find((p) => p.inline_data);
  check('gemini: generateContent on the default model, key in the header only', up.length === 2
    && up.every((c) => c.url === 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent' && c.headers['x-goog-api-key'] === KEY.gemini && !c.url.includes('key=')),
    up.map((c) => c.url).join(' '));
  check('gemini: audio is sent inline as base64 with a verbatim JSON instruction', audioPart?.inline_data.mime_type === 'audio/webm'
    && Buffer.from(audioPart.inline_data.data, 'base64').length === made.bytes[0] && /word for word/.test(body.contents[0].parts[0].text) && /Sarah Okafor/.test(body.contents[0].parts[0].text)
    && body.generationConfig?.responseMimeType === 'application/json', JSON.stringify(body.generationConfig));
  const g0 = r.parts[0]?.items || [];
  check('gemini: sane items with wall-clock times (fenced JSON and mm:ss tolerated)', r.error === null && r.parts.length === 2 && g0.length === 2 && g0[0].startWall === t0 + 800
    && g0[1].startWall === t0 + 7200 + GAP && g0[1].text.startsWith("Let's start") && r.parts[1].items.length === 2 && r.parts.every((p) => p.provider === 'gemini' && p.items.every((i) => i.endWall >= i.startWall && i.speaker === null)),
    JSON.stringify([r.error, g0]));

  // elevenlabs
  const word = (text, start, end, speaker) => ({ text, start, end, type: 'word', speaker_id: speaker, logprob: -0.1 });
  const sp = (t) => ({ text: ' ', start: t, end: t, type: 'spacing', speaker_id: null });
  mock.elevenlabs = (route) => {
    const words = [
      word('Good', 0.5, 0.8, 'speaker_0'), sp(0.8), word('morning', 0.8, 1.2, 'speaker_0'), sp(1.2), word('everyone.', 1.2, 1.8, 'speaker_0'), sp(1.8),
      word('Shall', 1.9, 2.1, 'speaker_0'), sp(2.1), word('we', 2.1, 2.2, 'speaker_0'), sp(2.2), word('begin?', 2.2, 2.7, 'speaker_0'), sp(2.7),
      { text: '(laughter)', start: 2.8, end: 3.2, type: 'audio_event', speaker_id: 'speaker_1' },
      word('Yes,', 3.4, 3.7, 'speaker_1'), sp(3.7), word('go', 3.7, 3.9, 'speaker_1'), sp(3.9), word('ahead.', 3.9, 4.4, 'speaker_1'),
    ];
    return json(route, 200, { language_code: 'en', language_probability: 0.99, text: 'Good morning everyone. Shall we begin? Yes, go ahead.', words });
  };
  calls = [];
  r = await runJob({ engine: 'cloud', provider: 'elevenlabs', redo: true }, { settings: { key_elevenlabs: KEY.elevenlabs } });
  up = calls.filter((c) => c.method === 'POST');
  const ef = up[0]?.fields || {};
  check('elevenlabs: speech-to-text request with xi-api-key and the contract fields', up.length === 2 && up[0].url === 'https://api.elevenlabs.io/v1/speech-to-text'
    && up[0].headers['xi-api-key'] === KEY.elevenlabs && ef.model_id === 'scribe_v2' && ef.language_code === 'en' && ef.diarize === 'true' && ef.timestamps_granularity === 'word' && ef.file?.size === made.bytes[0],
    JSON.stringify({ ...ef, file: ef.file?.filename }));
  const e0 = r.parts[0]?.items || [];
  check('elevenlabs: words grouped by sentence and speaker, sound tags dropped', r.error === null && e0.length === 3 && e0[0].text === 'Good morning everyone.' && e0[0].speaker === 'Speaker 1'
    && e0[1].text === 'Shall we begin?' && e0[2].text === 'Yes, go ahead.' && e0[2].speaker === 'Speaker 2' && e0[0].startWall === t0 + 500 && near(e0[2].endWall, t0 + 4400, 2), JSON.stringify(e0));
  check('elevenlabs: paragraphs break on the speaker change', r.paragraphs.length >= 2 && r.paragraphs[0].speaker === 'Speaker 1' && r.paragraphs[0].text === 'Good morning everyone. Shall we begin?' && r.paragraphs[1].speaker === 'Speaker 2',
    JSON.stringify(r.paragraphs.slice(0, 2)));

  // openai, text-only response
  mock.openai = (route) => json(route, 200, { text: 'Good morning everyone. The portal goes live on March fifteenth. Dr. Lee agreed, and design is complete.', usage: { type: 'tokens', input_tokens: 120, output_tokens: 24, total_tokens: 144 } });
  calls = [];
  r = await runJob({ engine: 'cloud', provider: 'openai', redo: true }, { settings: { key_openai: KEY.openai } });
  up = calls.filter((c) => c.method === 'POST');
  const of = up[0]?.fields || {};
  check('openai: request shape (gpt-transcribe, json, bearer key)', up.length === 2 && up[0].url === 'https://api.openai.com/v1/audio/transcriptions' && up[0].headers.authorization === `Bearer ${KEY.openai}`
    && of.model === 'gpt-transcribe' && of.response_format === 'json' && of.language === 'en' && of['timestamp_granularities[]'] === undefined, JSON.stringify({ ...of, file: of.file?.filename }));
  const o0 = r.parts[0]?.items || [];
  const segSpan = made.audioMs[0] + GAP;
  check('openai: text-only answer becomes sentence items with interpolated times', r.error === null && o0.length === 3 && o0[0].text === 'Good morning everyone.' && o0[2].text.startsWith('Dr. Lee agreed')
    && o0[0].startWall === t0 && o0.every((i, k) => i.endWall > i.startWall && (k === 0 || i.startWall >= o0[k - 1].startWall)) && near(o0[2].endWall, t0 + segSpan, 5), JSON.stringify([r.error, o0, t0, segSpan]));

  // custom OpenAI-compatible endpoint
  mock.custom = (route, call) => (call.method === 'GET' ? json(route, 200, { data: [] }) : json(route, 200, { text: ' Hello from a private server.', segments: [{ start: 0.2, end: 2.0, text: ' Hello from a private server.' }] }));
  calls = [];
  r = await runJob({ engine: 'cloud', provider: 'custom', redo: true }, { settings: { key_custom: KEY.custom, customBaseUrl: 'https://stt.example.test/v1/', cloudProvider: 'custom', cloudModel: 'my-whisper' } });
  up = calls.filter((c) => c.method === 'POST');
  check('custom: uses the configured address, model and key', r.error === null && up.length === 2 && up[0].url === 'https://stt.example.test/v1/audio/transcriptions' && up[0].fields.model === 'my-whisper'
    && up[0].headers.authorization === `Bearer ${KEY.custom}` && r.parts[0].items[0]?.text === 'Hello from a private server.', JSON.stringify([r.error, up.map((c) => c.url)]));

  // testCloudKey
  mock.groq = (route) => json(route, 200, { object: 'list', data: [{ id: 'whisper-large-v3-turbo' }] });
  mock.gemini = (route) => json(route, 200, { models: [] });
  mock.elevenlabs = (route) => json(route, 200, { subscription: { tier: 'free' } });
  mock.openai = (route) => json(route, 401, { error: { message: 'Incorrect API key provided', code: 'invalid_api_key' } });
  calls = [];
  const keyTests = await page.evaluate(async () => {
    const stt = await import('/js/stt/index.js');
    const out = {};
    for (const p of ['groq', 'gemini', 'elevenlabs', 'custom', 'openai']) {
      try { out[p] = await stt.testCloudKey(p); } catch (err) { out[p] = { name: err.name, message: err.message }; }
    }
    return out;
  });
  const keyCall = (p) => calls.find((c) => c.provider === p && c.method === 'GET');
  check('testCloudKey: groq GET /models with the bearer key', keyTests.groq?.ok === true && keyCall('groq')?.url === 'https://api.groq.com/openai/v1/models' && keyCall('groq').headers.authorization === `Bearer ${KEY.groq}`, JSON.stringify(keyTests.groq));
  check('testCloudKey: gemini GET v1beta/models with x-goog-api-key', keyTests.gemini?.ok === true && keyCall('gemini')?.url === 'https://generativelanguage.googleapis.com/v1beta/models' && keyCall('gemini').headers['x-goog-api-key'] === KEY.gemini, JSON.stringify(keyTests.gemini));
  check('testCloudKey: elevenlabs GET /v1/user with xi-api-key', keyTests.elevenlabs?.ok === true && keyCall('elevenlabs')?.url === 'https://api.elevenlabs.io/v1/user' && keyCall('elevenlabs').headers['xi-api-key'] === KEY.elevenlabs, JSON.stringify(keyTests.elevenlabs));
  check('testCloudKey: custom GET <base>/models', keyTests.custom?.ok === true && keyCall('custom')?.url === 'https://stt.example.test/v1/models', JSON.stringify(keyTests.custom));
  check('testCloudKey: a rejected key throws the UserError wording', keyTests.openai?.name === 'UserError' && /^That key was not accepted\./.test(keyTests.openai.message) && keyCall('openai')?.url === 'https://api.openai.com/v1/models', JSON.stringify(keyTests.openai));
  check('keys: no request URL ever contained a key', calls.every((c) => !Object.values(KEY).some((k) => c.url.includes(k))));

  // ===== (5) buildParagraphs and wallAt units =====
  const units = await page.evaluate(async () => {
    const { buildParagraphs, wallAt, CLOUD_PROVIDERS, DEVICE_MODELS } = await import('/js/stt/index.js');
    const T = 1_800_000_000_000;
    const item = (s, e, text, speaker = null) => ({ startWall: T + s * 1000, endWall: T + e * 1000, text, speaker });
    const part = (segIdx, items) => ({ recId: 'x', segIdx, engine: 'cloud', provider: 'groq', model: 'm', at: 1, items });
    const sentence = (n) => 'W' + Array.from({ length: n }, (_, i) => 'word' + i).join(' ').slice(1) + '.';
    // pause: 1.5 s stays together, 2.5 s splits
    const pause = buildParagraphs([part(0, [item(0, 2, 'One.'), item(3.5, 5, 'Two.'), item(7.5, 9, 'Three.')])]);
    // ~90 words: four 30-word sentences back to back -> split after the third
    const long = buildParagraphs([part(0, [0, 1, 2, 3].map((k) => item(k * 10, k * 10 + 10, sentence(30))))]);
    // a long unbroken item is split at sentence ends inside it too
    const oneItem = buildParagraphs([part(0, [item(0, 60, [sentence(50), sentence(50), sentence(20)].join(' '))])]);
    const speakers = buildParagraphs([part(0, [item(0, 2, 'Hello there.', 'Speaker 1'), item(2.1, 4, 'Hi.', 'Speaker 2'), item(4.1, 6, 'Welcome.', 'Speaker 2')])]);
    const solo = buildParagraphs([part(0, [item(0, 2, 'Hello there.', 'Speaker 1'), item(2.1, 4, 'Welcome.', 'Speaker 1')])]);
    // parts out of order, across a segment boundary with no pause, with an empty part in between
    const order = buildParagraphs([part(2, [item(10, 12, 'C.')]), part(0, [item(0, 5, 'A.')]), part(1, []), part(3, [item(12.5, 14, 'D.')])]);
    const many = buildParagraphs([part(0, Array.from({ length: 12 }, (_, k) => item(k * 10, k * 10 + 1, `Line ${k}.`)))]);

    // A sermon recorded from the pews: the preacher holds the floor, two neighbours chat in short bursts.
    // The voice numbers restart in the second part, as the services that label voices really do, so the
    // preacher is "Speaker 1" in the first part and "Speaker 2" in the second. Counting part by part is what
    // survives that. (The real labels also carry a part prefix; it is added where the provider is parsed,
    // not here, so these are the bare names buildParagraphs actually receives.)
    const sermon = buildParagraphs([
      part(0, [item(0, 120, 'Preaching at length.', 'Speaker 1'), item(30, 33, 'Pass me the order of service.', 'Speaker 2'),
        item(60, 62, 'Is it nearly over?', 'Speaker 3'), item(130, 240, 'Still preaching.', 'Speaker 1')]),
      part(1, [item(300, 303, 'He means the second point.', 'Speaker 1'), item(310, 430, 'The sermon continues.', 'Speaker 2')]),
    ]);
    // One voice only: nothing is an aside, because there is nothing to compare it with.
    const soloAside = buildParagraphs([part(0, [item(0, 120, 'Preaching.', 'Speaker 1')])]);
    // No labels at all (the default transcription service): nothing may be thrown away on a guess.
    const unlabelled = buildParagraphs([part(0, [item(0, 120, 'Preaching.'), item(30, 33, 'Chatting.')])]);
    const seg = { startWall: T, timeline: [{ t: 0, wall: T }, { t: 6, wall: T + 66000 }, { t: 9, wall: T + 200000 }] };
    return {
      pause, long: long.map((p) => p.text.split(' ').length), oneItem: oneItem.map((p) => ({ words: p.text.split(' ').length, s: p.startWall - T, e: p.endWall - T })),
      speakers, solo, order, ids: many.map((p) => p.id), empty: buildParagraphs([]),
      sermon: sermon.map((p) => ({ speaker: p.speaker, aside: p.aside, text: p.text })),
      soloAside: soloAside.map((p) => p.aside), unlabelled: unlabelled.map((p) => p.aside),
      wall: [wallAt(seg, 0) - T, wallAt(seg, 5.999) - T, wallAt(seg, 6) - T, wallAt(seg, 8.5) - T, wallAt(seg, 10) - T, wallAt({ startWall: T }, 3) - T, wallAt({ startWall: T, timeline: [] }, -1) - T],
      providers: CLOUD_PROVIDERS.map((p) => ({ ...p })), models: DEVICE_MODELS.map((m) => ({ ...m })), T,
    };
  });
  check('paragraphs: a pause over 2 s starts a new paragraph, a shorter one does not', units.pause.length === 2 && units.pause[0].text === 'One. Two.' && units.pause[1].text === 'Three.'
    && units.pause[0].startWall === units.T && units.pause[0].endWall === units.T + 5000, JSON.stringify(units.pause));
  check('paragraphs: split after about 90 words at a sentence end', JSON.stringify(units.long) === '[90,30]', JSON.stringify(units.long));
  check('paragraphs: a single long item is split at its sentence ends with interpolated times', units.oneItem.length === 2 && units.oneItem[0].words === 100 && units.oneItem[1].words === 20
    && units.oneItem[0].s === 0 && units.oneItem[1].e === 60000 && near(units.oneItem[0].e, 50000, 1500), JSON.stringify(units.oneItem));
  // The preacher talks for 230 s in part 0 and the neighbours for 5 s, so the neighbours are the asides. In
  // part 1 the numbering restarts and the roles swap, which is exactly what per-part counting has to survive.
  const asides = units.sermon.filter((p) => p.aside).map((p) => p.text);
  const kept = units.sermon.filter((p) => !p.aside).map((p) => p.speaker);
  check('paragraphs: in each part, the voice that talks longest is the main one',
    kept.join('|') === 'Speaker 1|Speaker 1|Speaker 2', JSON.stringify(units.sermon));
  check('paragraphs: the other voices are marked as asides, counted part by part',
    asides.length === 3 && asides.includes('Pass me the order of service.') && asides.includes('Is it nearly over?')
    && asides.includes('He means the second point.'), JSON.stringify(asides));
  check('paragraphs: one voice on its own is never an aside', units.soloAside.every((a) => a === false), JSON.stringify(units.soloAside));
  check('paragraphs: without speaker labels nothing is marked as an aside', units.unlabelled.every((a) => a === false), JSON.stringify(units.unlabelled));

  check('paragraphs: speaker change starts a new paragraph', units.speakers.length === 2 && units.speakers[0].speaker === 'Speaker 1' && units.speakers[1].speaker === 'Speaker 2' && units.speakers[1].text === 'Hi. Welcome.', JSON.stringify(units.speakers));
  check('paragraphs: a single voice is left unlabelled', units.solo.length === 1 && units.solo[0].speaker === null);
  check('paragraphs: parts are ordered by segment and ids run P0001...', units.order.map((p) => p.text).join('|') === 'A.|C. D.' && JSON.stringify(units.ids.slice(0, 2).concat(units.ids.slice(-1))) === '["P0001","P0002","P0012"]' && units.empty.length === 0,
    JSON.stringify([units.order, units.ids]));
  check('wallAt: uses the last timeline entry at or before the time', JSON.stringify(units.wall) === JSON.stringify([0, 5999, 66000, 68500, 201000, 3000, 0]), JSON.stringify(units.wall));
  const ids = units.providers.map((p) => p.id).join(',');
  check('tables: five cloud providers and three device models with the contract fields', ids === 'groq,openai,gemini,elevenlabs,custom'
    && units.providers.every((p) => p.label && typeof p.defaultModel === 'string' && Array.isArray(p.models) && p.keySetting === 'key_' + p.id && 'keyHelpUrl' in p && typeof p.note === 'string' && typeof p.supportsSpeakers === 'boolean' && 'pricePerHourUsd' in p)
    && units.providers.find((p) => p.id === 'elevenlabs').supportsSpeakers === true
    && units.models.map((m) => m.id).join(',') === 'moonshine-tiny,moonshine-base,whisper-base.en' && units.models.every((m) => m.label && m.sizeMb > 0 && m.note && /^onnx-community\//.test(m.hfRepo)), ids);

  // ===== (6) on-device path =====
  const pcmInfo = await page.evaluate(async (recId) => {
    const db = await import('/js/core/db.js');
    const { decodeTo16k, splitByEnergy } = await import('/js/stt/pcm.js');
    const seg = await db.getSegment(recId, 0);
    const before = seg.data.byteLength;
    const pcm = await decodeTo16k(seg.data);
    let peak = 0;
    for (let i = 0; i < pcm.length; i++) peak = Math.max(peak, Math.abs(pcm[i]));

    // independent speech measure: 20 ms frames well above the segment's loud level
    const frame = 320, n = Math.floor(pcm.length / frame), rms = new Float32Array(n);
    for (let f = 0; f < n; f++) { let s = 0; for (let i = 0; i < frame; i++) s += pcm[f * frame + i] ** 2; rms[f] = Math.sqrt(s / frame); }
    const loud = Float32Array.from(rms).sort()[Math.floor(n * 0.99)];
    const speechFrames = [...rms.keys()].filter((f) => rms[f] > loud * 0.2);
    const covered = (pieces) => speechFrames.filter((f) => pieces.some((p) => f * frame >= p.startSample && (f + 1) * frame <= p.endSample)).length / speechFrames.length;
    const shape = (pieces, max) => ({
      count: pieces.length, maxLen: Math.max(...pieces.map((p) => p.end - p.start)), coverage: covered(pieces),
      ordered: pieces.every((p, i) => p.end > p.start && (i === 0 || p.start >= pieces[i - 1].end)), total: pieces.reduce((s, p) => s + p.end - p.start, 0), max,
    });
    const real20 = splitByEnergy(pcm, { maxSec: 20 });
    const real4 = splitByEnergy(pcm, { maxSec: 4 });

    // synthetic: 3 s silence, 5 s of sound, 10 s silence, 50 s of sound (18 to 68 s) with one quiet dip at 33.0 to 33.3 s,
    // which falls inside the window where the first cut has to be made
    const sr = 16000, synth = new Float32Array(sr * 70);
    let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
    const fill = (from, to, amp) => { for (let i = Math.floor(from * sr); i < Math.floor(to * sr); i++) synth[i] = rnd() * amp; };
    fill(0, 70, 0.0005); fill(3, 8, 0.2); fill(18, 68, 0.2); fill(33.0, 33.3, 0.012);
    const sp = splitByEnergy(synth, { maxSec: 20 });
    return {
      intact: seg.data.byteLength === before, seconds: pcm.length / 16000, isF32: pcm instanceof Float32Array, peak, audioMs: seg.audioMs,
      real20: shape(real20, 20), real4: shape(real4, 4),
      synth: sp.map((p) => [Number(p.start.toFixed(2)), Number(p.end.toFixed(2))]),
      silent: splitByEnergy(new Float32Array(sr * 5)).length, empty: splitByEnergy(new Float32Array(0)).length,
    };
  }, recId);
  check('device: a real stored segment decodes to 16 kHz mono PCM and the stored bytes stay intact', pcmInfo.isF32 && pcmInfo.intact && near(pcmInfo.seconds, pcmInfo.audioMs / 1000, 1.5) && pcmInfo.peak > 0.02, JSON.stringify({ s: pcmInfo.seconds, peak: pcmInfo.peak }));
  check('device: splitter on real speech keeps pieces within the limit and covers the speech', pcmInfo.real20.count >= 1 && pcmInfo.real20.maxLen <= 20.01 && pcmInfo.real20.ordered && pcmInfo.real20.coverage >= 0.98, JSON.stringify(pcmInfo.real20));
  check('device: a tighter limit cuts the same speech into more pieces without losing any', pcmInfo.real4.count > pcmInfo.real20.count && pcmInfo.real4.maxLen <= 4.01 && pcmInfo.real4.ordered && pcmInfo.real4.coverage >= 0.98, JSON.stringify(pcmInfo.real4));
  const sy = pcmInfo.synth;
  check('device: splitter skips silence and starts just before the sound', sy.length >= 4 && near(sy[0][0], 2.8, 0.05) && near(sy[0][1], 8.3, 0.05) && near(sy[1][0], 17.8, 0.05) && near(sy[sy.length - 1][1], 68.3, 0.05), JSON.stringify(sy));
  check('device: long unbroken sound is cut at the quietest recent point, every piece within 20 s', sy.every(([s, e]) => e - s <= 20.01) && sy.slice(1).every(([s], i) => s >= sy[i][1])
    && near(sy[1][1], 33.15, 0.16), JSON.stringify(sy));
  check('device: pure silence and empty audio give no pieces', pcmInfo.silent === 0 && pcmInfo.empty === 0);

  const support = await page.evaluate(async () => (await import('/js/stt/index.js')).deviceSupport());
  check('deviceSupport: shape and recommendation match WebGPU availability', typeof support.webgpu === 'boolean' && typeof support.warning === 'string'
    && support.recommendedModel === (support.webgpu ? 'moonshine-base' : 'moonshine-tiny'), JSON.stringify(support));

  // the real worker boots with the vendored runtime, and fails cleanly when the model host is blocked
  const workerInfo = await page.evaluate(async () => {
    const { acquireSession, releaseSession } = await import('/js/stt/device.js');
    const info = await Promise.race([acquireSession().info(), new Promise((r) => setTimeout(() => r({ timeout: true }), 20000))]);
    releaseSession();   // every acquire is paired with a release, as in the job runner
    return info;
  });
  check('device worker: starts and points the runtime at the vendored files', workerInfo.type === 'info' && String(workerInfo.wasmPaths) === `${origin}/vendor/ort/` && typeof workerInfo.version === 'string', JSON.stringify(workerInfo));
  r = await runJob({ engine: 'device', model: 'moonshine-tiny', redo: true });
  check('device worker: blocked model host gives the plain download message', r.error?.name === 'UserError'
    && r.error.message === 'The on-device model could not be downloaded. Check the connection and try again. It only needs to download once.', JSON.stringify(r.error));
  check('device worker: the job is marked error, nothing is written, and the model host was really asked', r.transcript.status === 'error' && r.transcript.engine === 'device' && r.transcript.model === 'moonshine-tiny' && r.transcript.provider === null
    && r.parts.length === 0 && hfRequests.some((u) => u.includes('onnx-community/moonshine-tiny-ONNX')) && r.progress.some((p) => p.phase === 'model'), JSON.stringify([r.transcript, hfRequests.slice(0, 2)]));

  // full job flow with a stand-in for the model
  r = await runJob({ engine: 'device', model: 'moonshine-base' }, { fakeDevice: true });
  const d0 = r.parts[0]?.items || [], d1 = r.parts[1]?.items || [];
  const fake0 = r.fake.filter((f) => f.segIdx === 0), fake1 = r.fake.filter((f) => f.segIdx === 1);
  check('device job: completes with a part per segment', r.error === null && r.transcript.status === 'done' && r.transcript.segmentsDone === 2 && r.transcript.engine === 'device' && r.transcript.model === 'moonshine-base'
    && r.parts.length === 2 && r.parts.every((p) => p.engine === 'device' && p.model === 'moonshine-base'), JSON.stringify([r.error, r.transcript]));
  check('device job: the model is handed 16 kHz Float32Array pieces of at most 20 s, one per piece', fake0.length >= 1 && fake1.length >= 1 && r.fake.every((f) => f.isF32 && f.length === Math.round((f.end - f.start) * 16000) && f.length <= 20 * 16000 + 1), JSON.stringify(r.fake));
  check('device job: item times come from piece boundaries through the timeline', d0.length === fake0.length && d0.every((it, k) => {
    const f = fake0[k];
    const expectStart = t0 + Math.round(f.start * 1000) + (f.start >= 6 ? GAP : 0);
    return near(it.startWall, expectStart, 2) && it.endWall >= it.startWall && it.text === `Piece 0-${k} spoke here.` && it.speaker === null;
  }), JSON.stringify([d0, fake0, t0]));
  check('device job: hallucinated text from the model is filtered too', d1.length === fake1.length - 1 && !d1.some((i) => /watching/i.test(i.text)), JSON.stringify(d1));
  check('device job: progress carries a fraction and a plain message', r.progress.length >= 3 && r.progress.every((p) => p.phase === 'transcribing' && p.fraction >= 0 && p.fraction <= 1 && p.total === 2 && typeof p.message === 'string')
    && r.progress[r.progress.length - 1].fraction === 1, JSON.stringify(r.progress.slice(-2)));

  r = await runJob({ engine: 'device', model: 'moonshine-base', redo: true }, { fakeDevice: true, abortWhenDone: 1 });
  const cancelled = { name: r.error?.name, status: r.transcript.status, parts: r.parts.length };
  r = await runJob({ engine: 'device', model: 'moonshine-base' }, { fakeDevice: true });
  check('device job: cancel leaves partial, the next call transcribes only the missing segment', cancelled.name === 'AbortError' && cancelled.status === 'partial' && cancelled.parts === 1
    && r.error === null && r.transcript.status === 'done' && r.parts.length === 2 && r.fake.length > 0 && r.fake.every((f) => f.segIdx === 1), JSON.stringify([cancelled, r.fake.map((f) => f.segIdx)]));

  // ===== (7) estimateJob =====
  const est = await page.evaluate(async (recId) => {
    const stt = await import('/js/stt/index.js');
    const db = await import('/js/core/db.js');
    const groqDone = await stt.estimateJob(recId, { engine: 'cloud', provider: 'groq' });
    await db.clearTranscript(recId);
    // a job that died with its tab leaves 'running' behind
    await db.patchRecording(recId, (rec) => ({ transcript: { ...rec.transcript, status: 'running' } }));
    const groq = await stt.estimateJob(recId, { engine: 'cloud', provider: 'groq' });
    const healed = (await db.getRecording(recId)).transcript.status;
    const eleven = await stt.estimateJob(recId, { engine: 'cloud', provider: 'elevenlabs' });
    const gemini = await stt.estimateJob(recId, { engine: 'cloud', provider: 'gemini' });
    const device = await stt.estimateJob(recId, { engine: 'device' });
    let missing = null;
    try { await stt.estimateJob('rec_nope', { engine: 'cloud', provider: 'groq' }); } catch (err) { missing = err.name; }
    return { groqDone, groq, eleven, gemini, device, healed, missing };
  }, recId);
  const hours = (made.audioMs[0] + made.audioMs[1]) / 3600000;
  check('estimateJob: groq cost equals hours * 0.04', est.groq.audioMs === made.audioMs[0] + made.audioMs[1] && est.groq.segments === 2 && near(est.groq.costUsd, hours * 0.04, 1e-9), JSON.stringify(est.groq));
  check('estimateJob: remaining work reflects what is already transcribed', est.groqDone.remainingSegments === 0 && est.groqDone.remainingCostUsd === 0 && est.groq.remainingSegments === 2 && near(est.groq.remainingCostUsd, est.groq.costUsd, 1e-12), JSON.stringify(est.groqDone));
  check('estimateJob: other prices, and null cost on device or when unknown', near(est.eleven.costUsd, hours * 0.2, 1e-9) && est.gemini.costUsd === null && est.device.costUsd === null && est.device.estimatedMs > 0 && est.missing === 'UserError', JSON.stringify([est.eleven, est.gemini, est.device, est.missing]));
  check('estimateJob: a stale "running" state left by a dead job is cleared', est.healed === 'none', est.healed);


  // ===== (8) findings from review =====
  // notes are removed when the transcript they point at changes
  mock.groq = (route, call) => json(route, 200, groqResponse(call.fields.file?.filename === 'segment-0002.webm' ? 1 : 0));
  const withNotes = () => page.evaluate(async (recId) => {
    const db = await import('/js/core/db.js');
    await db.putNotes(recId, { generated_by: 'basic', title: 'Old notes', topics: [{ title: 'Old heading', start_para: 'P0001', end_para: 'P0003' }] });
    await db.patchRecording(recId, (rec) => ({ notes: { ...rec.notes, status: 'done', backend: 'basic' } }));
  }, recId);
  const notesNow = () => page.evaluate(async (recId) => {
    const db = await import('/js/core/db.js');
    return { stored: await db.getNotes(recId), status: (await db.getRecording(recId)).notes.status };
  }, recId);
  await runJob({ engine: 'cloud', provider: 'groq', redo: true });
  await withNotes();
  r = await runJob({ engine: 'cloud', provider: 'groq' });
  let n = await notesNow();
  check('notes: a job with nothing left to do keeps the notes', r.error === null && n.stored?.title === 'Old notes' && n.status === 'done', JSON.stringify(n));
  r = await runJob({ engine: 'cloud', provider: 'groq', redo: true });
  n = await notesNow();
  check('notes: "transcribe again" removes notes that point at the old paragraphs', r.error === null && n.stored === null && n.status === 'none', JSON.stringify(n));
  await withNotes();
  await page.evaluate(async (recId) => {
    const db = await import('/js/core/db.js');
    const parts = await db.listTranscriptParts(recId);
    await db.clearTranscript(recId);
    await db.putTranscriptPart(parts[1]);      // as after a job that failed on the first segment
  }, recId);
  r = await runJob({ engine: 'cloud', provider: 'groq' });
  n = await notesNow();
  check('notes: a resumed job that fills in an earlier part removes the notes too', r.error === null && r.parts.length === 2 && n.stored === null && n.status === 'none', JSON.stringify(n));

  // a 400 is not proof of bad audio: a crash-recovered segment must not be written off because of a wrong key
  const setTruncated = (flags) => page.evaluate(async ({ recId, flags }) => {
    const db = await import('/js/core/db.js');
    for (const [idx, truncated] of flags.entries()) await db.putSegment({ ...(await db.getSegment(recId, idx)), truncated });
  }, { recId, flags });
  await setTruncated([true, false]);
  const geminiBadKey = { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT', details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID', domain: 'googleapis.com' }] } };
  const geminiOk = (rows) => ({ candidates: [{ content: { role: 'model', parts: [{ text: JSON.stringify(rows) }] }, finishReason: 'STOP', index: 0 }] });
  mock.gemini = (route) => json(route, 400, geminiBadKey);
  calls = [];
  r = await runJob({ engine: 'cloud', provider: 'gemini', redo: true });
  check('bad key as HTTP 400 (Gemini): "key was not accepted", and the recovered segment is not marked unreadable',
    r.error?.code === 'auth' && /^That key was not accepted\./.test(r.error.message) && r.parts.length === 0 && calls.filter((c) => c.method === 'POST').length === 1, JSON.stringify([r.error, r.parts]));
  const geminiKeyTest = await page.evaluate(async () => {
    const stt = await import('/js/stt/index.js');
    try { return await stt.testCloudKey('gemini'); } catch (err) { return { name: err.name, message: err.message }; }
  });
  check('testCloudKey: a wrong Gemini key reads as a key problem', /^That key was not accepted\./.test(geminiKeyTest.message || ''), JSON.stringify(geminiKeyTest));
  mock.gemini = (route) => json(route, 400, { error: { code: 400, message: 'Invalid value at generation_config.response_mime_type', status: 'INVALID_ARGUMENT' } });
  r = await runJob({ engine: 'cloud', provider: 'gemini', redo: true });
  check('a rejected request (HTTP 400, nothing about the audio) fails the job instead of leaving a silent hole', r.error?.code === 'rejected' && r.parts.length === 0 && r.transcript.status === 'error', JSON.stringify([r.error, r.parts]));
  const badAudio = { error: { code: 400, message: 'The audio file could not be decoded. Invalid audio format.', status: 'INVALID_ARGUMENT' } };
  await setTruncated([true, true]);
  mock.gemini = (route) => json(route, 400, badAudio);
  r = await runJob({ engine: 'cloud', provider: 'gemini', redo: true });
  check('"bad audio" before any upload has succeeded is not trusted either', r.error?.code === 'rejected' && r.parts.length === 0, JSON.stringify([r.error, r.parts]));
  await setTruncated([true, false]);
  mock.gemini = (route, call, i) => (i === 0 ? json(route, 400, badAudio) : json(route, 200, geminiOk([{ start: 0.5, end: 5, text: 'The second topic is the budget.' }])));
  calls = [];
  r = await runJob({ engine: 'cloud', provider: 'gemini', redo: true });
  const gapDoc = await page.evaluate(async (recId) => {
    const ex = await import('/js/export/index.js');
    return (await ex.buildDocModel(recId)).blocks.filter((b) => b.type === 'gap').map((b) => b.text);
  }, recId);
  check('a recovered segment the service really cannot read is skipped once another upload went through', r.error === null && r.transcript.status === 'done' && r.parts.length === 2
    && r.parts[0].note === 'unreadable' && r.parts[0].items.length === 0 && r.parts[1].items.length === 1, JSON.stringify([r.error, r.parts.map((x) => [x.segIdx, x.note, x.items.length])]));
  check('an unreadable part shows as a line in the transcript and exports', gapDoc.length === 1 && /could not be read/.test(gapDoc[0]), JSON.stringify(gapDoc));
  await setTruncated([false, false]);

  // an answer that was cut off is not saved as if it were whole
  mock.gemini = (route) => json(route, 200, { candidates: [{ content: { role: 'model', parts: [{ text: '[{"start": 0.5, "end": 6.1, "text": "For God so loved the world that he gave his only Son."}, {"start": 6.4, "end": 11.0, "text": "that whoever beli' }] }, finishReason: 'MAX_TOKENS', index: 0 }] });
  calls = [];
  r = await runJob({ engine: 'cloud', provider: 'gemini', redo: true });
  check('gemini: a cut-off answer (finishReason MAX_TOKENS) is asked for once more, then fails without saving the part',
    r.error?.code === 'cut-short' && /stopped part way/.test(r.error.message) && r.parts.length === 0 && calls.filter((c) => c.method === 'POST').length === 2, JSON.stringify([r.error, r.parts.length, calls.length]));
  mock.gemini = (route, call, i) => (i === 0
    ? json(route, 200, { candidates: [{ content: { parts: [{ text: '[{"start": 0, "end": 2, "text": "For God so"}' }] }, finishReason: 'RECITATION' }] })
    : json(route, 200, geminiOk([{ start: 0.5, end: 6, text: 'Who is going to carry this to the people?' }, { start: 6, end: 6.8, text: 'You.' }, { start: 7, end: 10, text: 'And that is the whole point.' }])));
  calls = [];
  r = await runJob({ engine: 'cloud', provider: 'gemini', redo: true });
  check('gemini: a one-off cut-off answer succeeds on the second try', r.error === null && r.parts.length === 2 && calls.filter((c) => c.method === 'POST').length === 3, JSON.stringify([r.error, calls.length]));
  check('gemini: a short real sentence ("You.") inside a passage is kept', r.parts[0]?.items.map((i) => i.text).join('|') === 'Who is going to carry this to the people?|You.|And that is the whole point.', JSON.stringify(r.parts[0]?.items.map((i) => i.text)));

  mock.openai = (route, call, i) => json(route, 200, { text: i === 0
    ? 'Who is going to carry this to the people? You. And that is the whole point. If you are joining us online, thanks for watching. Please subscribe. See you next week.'
    : 'Thank you for watching.' });
  r = await runJob({ engine: 'cloud', provider: 'openai', redo: true });
  const oTexts = (r.parts[0]?.items || []).map((i) => i.text);
  check('openai text: real short sentences survive, a whole answer that is an invented line is still dropped', r.error === null && oTexts.includes('You.') && oTexts.includes('Please subscribe.') && oTexts.length === 6 && r.parts[1]?.items.length === 0, JSON.stringify([oTexts, r.parts[1]?.items]));

  // speaker numbers are per upload, so labels say which part they belong to
  mock.elevenlabs = (route, call) => {
    const second = call.fields.file?.filename === 'segment-0002.webm';
    const words = second
      ? [word('Bob', 0.5, 0.8, 'speaker_0'), sp(0.8), word('again.', 0.8, 1.4, 'speaker_0'), sp(1.4), word('Alice', 2, 2.4, 'speaker_1'), sp(2.4), word('again.', 2.4, 3, 'speaker_1')]
      : [word('I', 0.5, 0.6, 'speaker_0'), sp(0.6), word('am', 0.6, 0.8, 'speaker_0'), sp(0.8), word('Alice.', 0.8, 1.4, 'speaker_0'), sp(1.4), word('I', 2, 2.1, 'speaker_1'), sp(2.1), word('am', 2.1, 2.3, 'speaker_1'), sp(2.3), word('Bob.', 2.3, 3, 'speaker_1')];
    return json(route, 200, { language_code: 'en', text: words.map((w) => w.text).join(''), words });
  };
  r = await runJob({ engine: 'cloud', provider: 'elevenlabs', redo: true });
  const labels = r.paragraphs.map((p) => `${p.speaker}: ${p.text}`);
  check('elevenlabs: the same speaker number in two parts is not shown as one person', r.error === null
    && labels.join(' / ') === 'Speaker 1: I am Alice. / Speaker 2: I am Bob. / Part 2, Speaker 1: Bob again. / Part 2, Speaker 2: Alice again.', labels.join(' / '));

  // cancel is honoured while a rate-limited upload waits
  mock.groq = (route) => json(route, 429, { error: { message: 'Rate limit reached for audio seconds per hour', type: 'seconds', code: 'rate_limit_exceeded' } }, { 'retry-after': '570', 'access-control-expose-headers': 'retry-after' });
  const waitCancel = await page.evaluate(async (recId) => {
    const stt = await import('/js/stt/index.js');
    const db = await import('/js/core/db.js');
    const ctl = new AbortController();
    const t0 = performance.now();
    setTimeout(() => ctl.abort(), 500);
    let error = null;
    try { await stt.transcribeRecording(recId, { engine: 'cloud', provider: 'groq', redo: true, signal: ctl.signal }); } catch (err) { error = err.name; }
    return { error, ms: Math.round(performance.now() - t0), status: (await db.getRecording(recId)).transcript.status, running: stt.isTranscribing(recId) };
  }, recId);
  check('cancel during a rate-limit wait stops the job at once', waitCancel.error === 'AbortError' && waitCancel.ms < 2500 && waitCancel.status === 'partial' && waitCancel.running === false, JSON.stringify(waitCancel));

  // the on-device worker is shared: it must outlive every job that uses it, and jobs take turns
  const shared = await page.evaluate(async () => {
    const dev = await import('/js/stt/device.js');
    const realSetTimeout = window.setTimeout;
    const idle = [];
    window.setTimeout = (fn, ms, ...rest) => (ms === 90000 ? (idle.push(fn), 0) : realSetTimeout(fn, ms, ...rest));
    try {
      const a = dev.acquireSession(), b = dev.acquireSession();
      dev.releaseSession();
      const armedWhileInUse = idle.length;
      idle.splice(0).forEach((fn) => fn());
      const deadWhileInUse = a.dead;
      dev.releaseSession();
      const armedWhenFree = idle.length;
      idle.splice(0).forEach((fn) => fn());
      const order = [];
      const first = await dev.waitForDeviceTurn();
      const ctl = new AbortController();
      const second = dev.waitForDeviceTurn(ctl.signal).then(() => order.push('second'), (err) => order.push('second ' + err.name));
      const third = dev.waitForDeviceTurn(undefined, () => order.push('third waits')).then((end) => { order.push('third'); end(); });
      await new Promise((resolve) => realSetTimeout(resolve, 50));
      const beforeEnd = [...order];
      ctl.abort();
      await second;
      first();
      await third;
      return { same: a === b, armedWhileInUse, deadWhileInUse, armedWhenFree, deadWhenFree: a.dead, beforeEnd, order };
    } finally { window.setTimeout = realSetTimeout; }
  });
  check('device: the shared worker is not shut down while a job still uses it', shared.same && shared.armedWhileInUse === 0 && shared.deadWhileInUse === false && shared.armedWhenFree === 1 && shared.deadWhenFree === true, JSON.stringify(shared));
  check('device: on-device jobs take turns, and a cancelled one leaves the line', shared.beforeEnd.join(',') === 'third waits' && shared.order.join(',') === 'third waits,second AbortError,third', JSON.stringify(shared.order));

  // a quiet talker next to a loud one is still speech
  const gate = await page.evaluate(async () => {
    const { splitByEnergy } = await import('/js/stt/pcm.js');
    const rate = 16000, pcm = new Float32Array(rate * 24);
    let seed = 7;
    const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x3fffffff - 1; };
    for (let i = 0; i < pcm.length; i++) pcm[i] = rand() * 0.0003;                       // room noise
    const talk = (fromSec, toSec, amp) => {                                              // 300 ms of "words", 150 ms pauses
      for (let t = fromSec; t < toSec; t += 0.45) for (let i = Math.round(t * rate); i < Math.round((t + 0.3) * rate); i++) pcm[i] = rand() * amp;
    };
    talk(0, 10, 0.3);
    talk(12, 22, 0.3 * 10 ** (-30 / 20));                                                // 30 dB quieter, still 30 dB above the noise
    const pieces = splitByEnergy(pcm, { sampleRate: rate, maxSec: 20 });
    const within = (a, b) => pieces.reduce((n, p) => n + Math.max(0, Math.min(p.end, b) - Math.max(p.start, a)), 0);
    return { pieces: pieces.length, loud: within(0, 10), quiet: within(12, 22), silence: within(22.6, 24) };
  });
  check('energy gate: speech 30 dB below the loudest talker is kept, silence is still skipped', gate.loud > 9 && gate.quiet > 9 && gate.silence < 0.2, JSON.stringify(gate));

  check('no uncaught page errors', pageErrors.length === 0, pageErrors.join(' | '));
} catch (err) {
  failures++;
  console.log(`FAIL - spec crashed :: ${err?.stack || err}`);
} finally {
  await browser.close().catch(() => {});
  server.close();
}

console.log(failures ? `\n${failures} check(s) failed` : '\nall checks passed');
process.exit(failures ? 1 : 0);
