// End-to-end journey. Plain Node script: prints one line per check, exits non-zero on any failure.
//   node tests/e2e.spec.mjs
// Drives the REAL screens and the REAL modules as one product, with Chromium's fake microphone playing
// tests/fixtures/gaps.wav (meeting speech, 20 s of silence, sermon speech). Only the outside world is
// replaced: Groq transcription and the Claude notes endpoint are answered by page.route mocks, because
// this machine has no keys and cannot reach those hosts.
//
//   a  all-day recording with silence skipped, checked in IndexedDB and with ffmpeg
//   b  cloud transcription, uploads answered out of order, transcript checked against the wall clock
//   c  AI sermon notes through the Notes panel
//   d  Word, PDF, Markdown, Text and Audio through the Export menu
//   e  everything survives a reload; a recording cut short by a killed browser is recovered
//   f  the app opens and records with no connection
//   g  a 20 hour day (240 parts) opens, exports and joins without waiting 20 hours
//
// Files the run produces go to a fresh folder under the system temp directory (TMPDIR).
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../scripts/serve.mjs';

// Playwright is installed globally on the build machine; a bare ESM import does not look there, require does.
const { chromium } = createRequire(import.meta.url)('playwright');

const here = dirname(fileURLToPath(import.meta.url));
const WAV = join(here, 'fixtures', 'gaps.wav');
const OUT = mkdtempSync(join(tmpdir(), 'longhand-e2e-'));
const SHOTS = join(here, '..', 'docs', 'screenshots');
mkdirSync(SHOTS, { recursive: true });
const GROQ_KEY = 'gsk_E2ETESTSECRETkey98765';
const CLAUDE_KEY = 'sk-ant-E2ETESTSECRETkey4321';
const RECORD_SECONDS = 70;           // 42 s of meeting, 20 s of silence, then the start of the sermon
const MIC_ARGS = ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${WAV}`, '--enable-precise-memory-info', '--js-flags=--expose-gc'];

let failures = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`ok - ${name}`);
  else { failures++; console.log(`FAIL - ${name}${detail ? ' :: ' + detail : ''}`); }
}
/** A check whose measurement is worth reading even when it passes. */
function measure(name, cond, detail) {
  check(name, cond, detail);
  if (cond) console.log(`#    ${detail}`);
}
/** One part of the journey. A failure inside it is reported and the later parts still run. */
async function part(name, fn) {
  try { await fn(); } catch (err) {
    failures++;
    console.log(`FAIL - ${name} stopped early :: ${String(err?.stack || err).split('\n').slice(0, 4).join(' | ')}`);
  }
}
const j = (v) => JSON.stringify(v);
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { maxBuffer: 512 * 1024 * 1024, ...opts });

/** Decodes an audio file all the way through and returns what came out. Nothing is trusted from headers. */
function decode(file) {
  const probe = run('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', file], { encoding: 'utf8' });
  const pcm = run('ffmpeg', ['-v', 'error', '-i', file, '-ac', '1', '-ar', '16000', '-f', 's16le', '-']);
  return {
    ok: probe.status === 0 && pcm.status === 0 && pcm.stdout.length > 0,
    codec: (probe.stdout || '').trim(),
    seconds: pcm.stdout.length / 32000,
    errors: String(pcm.stderr || '').trim().slice(0, 200),
  };
}

// ---------- mocks ----------

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
const json = (route, status, body) => route.fulfill({ status, headers: { ...CORS, 'content-type': 'application/json' }, body: JSON.stringify(body) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The parts of a multipart/form-data body: { name: { filename, data: Buffer } }. */
function parseMultipart(buffer, contentType) {
  const boundary = Buffer.from('--' + (contentType.match(/boundary=(.+)$/)?.[1] || ''));
  const out = {};
  let at = buffer.indexOf(boundary);
  while (at !== -1) {
    const next = buffer.indexOf(boundary, at + boundary.length);
    if (next === -1) break;
    const chunk = buffer.subarray(at + boundary.length + 2, next - 2);       // drop the CRLF on both sides
    const split = chunk.indexOf('\r\n\r\n');
    const head = chunk.subarray(0, split).toString('utf8');
    const name = head.match(/name="([^"]+)"/)?.[1];
    if (name) out[name] = { filename: head.match(/filename="([^"]+)"/)?.[1] || null, data: chunk.subarray(split + 4) };
    at = next;
  }
  return out;
}

/**
 * Groq stand-in. Each upload is saved, decoded to find how long it really is, and answered with three
 * timed pieces that name the file and the order it arrived in. The first upload of every pair is answered
 * late, so answers come back out of order the way they do on a real network.
 */
const groq = { uploads: [], models: 0, auth: new Set() };
async function groqRoute(route) {
  const req = route.request();
  if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
  const url = req.url();
  groq.auth.add(req.headers().authorization || '');
  if (url.endsWith('/models')) { groq.models++; return json(route, 200, { object: 'list', data: [{ id: 'whisper-large-v3-turbo' }] }); }
  if (!url.endsWith('/audio/transcriptions')) return json(route, 404, { error: { message: 'not mocked' } });

  const form = parseMultipart(req.postDataBuffer(), req.headers()['content-type'] || '');
  const order = groq.uploads.length + 1;
  const filename = form.file?.filename || 'missing';
  const segNo = Number(filename.match(/segment-(\d+)/)?.[1] || 0);
  const file = join(OUT, `upload-${String(order).padStart(2, '0')}-${filename}`);
  writeFileSync(file, form.file?.data || Buffer.alloc(0));
  const seconds = decode(file).seconds;
  groq.uploads.push({ order, filename, segNo, seconds, model: form.model?.data.toString(), format: form.response_format?.data.toString(), prompt: form.prompt?.data.toString() || '' });

  const piece = (id, from, to) => ({
    id, seek: 0, start: +(seconds * from).toFixed(2), end: +(seconds * to).toFixed(2),
    text: ` Part ${segNo} line ${id + 1} was spoken here and arrived in upload ${order}.`,
    tokens: [], temperature: 0, avg_logprob: -0.18, compression_ratio: 1.3, no_speech_prob: 0.01,
  });
  const segments = [piece(0, 0.04, 0.3), piece(1, 0.36, 0.62), piece(2, 0.68, 0.96)];
  if (order % 2 === 0) await sleep(450);
  return json(route, 200, { task: 'transcribe', language: 'english', duration: seconds, text: segments.map((s) => s.text).join(''), segments, x_groq: { id: `req_e2e_${order}` } });
}

/**
 * Claude stand-in. It reads the numbered paragraphs out of the request and answers with sermon notes that
 * point at those very paragraphs, as a streamed reply when a stream was asked for.
 */
const claude = { requests: [], models: 0, keys: new Set(), notes: null };
function notesFor(paragraphs) {
  const ids = paragraphs.map((p) => p.id);
  const half = Math.max(1, Math.ceil(ids.length / 2));
  const first = paragraphs[0], last = paragraphs[paragraphs.length - 1];
  const topics = [{ title: 'Planning and the launch timeline', start_para: ids[0], end_para: ids[half - 1] }];
  if (ids.length > half) topics.push({ title: 'Hope as an anchor for the soul', start_para: ids[half], end_para: ids[ids.length - 1] });
  return {
    title: 'Anchored in Hope',
    summary: 'The recording opens with planning and then turns to teaching on hope as an anchor that holds because of what it is fixed to.',
    topics,
    key_points: [{ text: 'Hope holds when it is fixed to something that does not move.', para_ids: [last.id] }],
    decisions: [],
    action_items: [],
    sermon: {
      scripture_refs: [{ ref: 'Hebrews 6:19', para_id: last.id }, { ref: 'Romans 15:13', para_id: first.id }],
      main_points: [
        { text: 'Hope is confidence in the character of God.', para_ids: [first.id] },
        { text: 'An anchor only works when it is attached to something fixed.', para_ids: [last.id] },
      ],
      // A quote must be an exact piece of its paragraph, so it is cut from the text that was sent.
      quotes: [{ para_id: first.id, text: first.text.split(' ').slice(0, 7).join(' ') }],
    },
  };
}
function sse(text) {
  const ev = (type, data) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
  const chunks = text.match(/[\s\S]{1,300}/g) || [];
  return ev('message_start', { message: { id: 'msg_e2e', type: 'message', role: 'assistant', model: 'claude-opus-5-6', content: [], stop_reason: null, usage: { input_tokens: 900, output_tokens: 1 } } })
    + ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
    + chunks.map((c) => ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: c } })).join('')
    + ev('content_block_stop', { index: 0 })
    + ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 400 } })
    + ev('message_stop', {});
}
async function claudeRoute(route) {
  const req = route.request();
  if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
  claude.keys.add(req.headers()['x-api-key'] || '');
  if (req.method() === 'GET') { claude.models++; return json(route, 200, { id: 'claude-opus-5-6', type: 'model', display_name: 'Claude Opus 5.6' }); }
  const body = JSON.parse(req.postData() || '{}');
  const content = body.messages?.[0]?.content;
  const text = typeof content === 'string' ? content : (content || []).map((b) => b.text || '').join('\n');
  const paragraphs = [...text.matchAll(/^\[(P\d{4}) \| [^\]]+\] (.*)$/gm)].map((m) => ({ id: m[1], text: m[2].trim() }));
  claude.requests.push({ model: body.model, stream: !!body.stream, paragraphs: paragraphs.length, kindMentioned: /sermon/i.test(JSON.stringify(body.system || '') + text) });
  if (!paragraphs.length) return json(route, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'no paragraphs in the request' } });
  claude.notes = notesFor(paragraphs);
  const answer = JSON.stringify(claude.notes);
  if (body.stream) return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'text/event-stream' }, body: sse(answer) });
  return json(route, 200, { id: 'msg_e2e', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: answer }], stop_reason: 'end_turn', usage: { input_tokens: 900, output_tokens: 400 } });
}

// ---------- page helpers ----------

const { server, port } = await startServer(0);
const origin = `http://127.0.0.1:${port}`;

const problems = [];
function watch(page, tag) {
  page.on('console', (m) => { if (m.type() === 'error') problems.push(`${tag} console: ${m.text()}`); });
  page.on('pageerror', (e) => problems.push(`${tag} pageerror: ${e.message}`));
}
async function prepare(context, { testTimings = null } = {}) {
  // Headless Chromium has a save dialog API but nobody to press Save, so exports take the download path.
  await context.addInitScript((timings) => {
    delete window.showSaveFilePicker;
    if (timings) localStorage.setItem('longhand:test', JSON.stringify(timings));
    window.__csp = [];
    document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
  }, testTimings);
  await context.route('https://api.groq.com/**', groqRoute);
  await context.route('https://api.anthropic.com/**', claudeRoute);
}
/** Pictures of the finished journey for docs/screenshots/, at the laptop size and the phone size. */
async function shots(page, name) {
  await page.evaluate(() => { document.querySelectorAll('.toast').forEach((t) => t.remove()); window.scrollTo(0, 0); });
  for (const [tag, width, height] of [['1280', 1280, 800], ['390', 390, 844]]) {
    await page.setViewportSize({ width, height });
    const full = await page.evaluate(() => document.documentElement.scrollHeight);
    await page.setViewportSize({ width, height: Math.min(Math.max(height, full), 4000) });
    await page.screenshot({ path: join(SHOTS, `journey-${name}-${tag}.png`) });
  }
  await page.setViewportSize({ width: 1280, height: 800 });
}
const hashIs = (page, re) => page.waitForFunction((src) => new RegExp(src).test(location.hash), re.source, { timeout: 20000 });
const recIdOf = async (page) => decodeURIComponent((await page.evaluate(() => location.hash)).split('/').pop());
const timerAtLeast = (page, seconds, timeout) => page.waitForFunction((want) => {
  const parts = (document.querySelector('#timer')?.textContent || '0').split(':').map(Number);
  return parts.reduce((n, p) => n * 60 + p, 0) >= want;
}, seconds, { timeout });
async function skipWelcome(page) {
  await page.waitForSelector('dialog.dialog-welcome[open]', { timeout: 20000 });
  await page.click('#welcome-skip');
  await page.waitForSelector('dialog.dialog-welcome', { state: 'detached' });
}
/** Everything IndexedDB holds for one recording, with the audio of each part as base64. */
const readRecording = (page, id, withAudio = true) => page.evaluate(async ({ id, withAudio }) => {
  const db = await import('/js/core/db.js');
  const rec = await db.getRecording(id);
  const metas = await db.listSegmentMeta(id);
  const audio = [];
  if (withAudio) for (const m of metas) {
    const bytes = new Uint8Array((await db.getSegment(id, m.idx)).data);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    audio.push(btoa(bin));
  }
  return { rec, metas, audio, looseChunks: await db.listChunkSegments(id), parts: await db.listTranscriptParts(id), notes: await db.getNotes(id) };
}, { id, withAudio });
/** Opens the Export menu and takes one item through to the downloaded file. */
async function exportVia(page, item) {
  await page.click('#export-btn');
  await page.waitForSelector('dialog.dialog-menu[open]');
  const [download] = await Promise.all([page.waitForEvent('download', { timeout: 30000 }), page.click(`#export-${item}`)]);
  const file = join(OUT, download.suggestedFilename());
  await download.saveAs(file);
  await page.waitForSelector('dialog.dialog-menu', { state: 'detached' });
  return { file, name: download.suggestedFilename() };
}

// =====================================================================================================
// Main journey: one browser, one profile, from first visit to a finished sermon document.
// =====================================================================================================

const browser = await chromium.launch({ args: MIC_ARGS });
const context = await browser.newContext({
  viewport: { width: 1280, height: 800 }, permissions: ['microphone', 'clipboard-read', 'clipboard-write'], acceptDownloads: true,
  locale: 'en-US', timezoneId: 'America/New_York',
});
await prepare(context, { testTimings: { segmentSeconds: 15, rotateGraceSeconds: 5 } });
let page = await context.newPage();
watch(page, '[main]');

let recId = null;          // the all-day sermon recording
let data = null;           // what IndexedDB holds for it after Stop
let kept = [];             // [from, to] wall-clock stretches that were really recorded
let skipped = [];          // [from, to] wall-clock stretches of skipped silence
let topicTitles = [];
let shortSegment = null;   // one real segment of a few seconds, reused by the scale check

await part('a: all-day recording', async () => {
  await page.goto(`${origin}/`);
  await skipWelcome(page);
  await page.locator('.view-record input[value="sermon"]').check({ force: true });
  await page.locator('.view-record input[value="allday"]').check({ force: true });
  await page.click('#record-btn');
  await page.waitForSelector('#timer', { timeout: 20000 });
  check('a: Record starts an all-day recording from the real screen (two taps after Skip)', true);

  // 50 s in, the fixture is in the middle of its 20 s of silence.
  await timerAtLeast(page, 50, 70000);
  check('a: during the silence the screen says silence is not being kept', await page.isVisible('.quiet-note'));
  await page.screenshot({ path: join(SHOTS, 'journey-allday-silence-1280.png') });
  const keptAtSilence = await page.innerText('#kept-audio');
  await timerAtLeast(page, RECORD_SECONDS, 40000);
  await page.click('#stop-btn');
  await hashIs(page, /^#\/recording\/rec_/);
  recId = await recIdOf(page);
  await page.waitForSelector('#player .player-play');

  data = await readRecording(page, recId);
  const { rec, metas, audio } = data;
  check('a: the recording is finished, all-day, with silence skipping on', rec.status === 'done' && rec.mode === 'allday' && rec.skipSilence === true && rec.kind === 'sermon' && rec.source === 'web', j([rec.status, rec.mode, rec.skipSilence, rec.kind]));
  check('a: several segments, numbered from 0 with no holes', metas.length >= 3 && metas.every((m, i) => m.idx === i) && rec.segmentCount === metas.length, `${metas.length} segments, segmentCount ${rec.segmentCount}`);
  check('a: no loose chunks left behind', data.looseChunks.length === 0, j(data.looseChunks));
  measure('a: kept audio is well under the wall-clock time (silence was skipped)', rec.elapsedMs >= RECORD_SECONDS * 1000 && rec.audioMs <= rec.elapsedMs - 10000 && rec.audioMs >= 35000,
    `elapsed ${(rec.elapsedMs / 1000).toFixed(1)} s, kept ${(rec.audioMs / 1000).toFixed(1)} s (kept when the silence began: ${keptAtSilence})`);

  let decodedTotal = 0;
  const bad = [];
  metas.forEach((m, i) => {
    const file = join(OUT, `segment-${String(i).padStart(2, '0')}.webm`);
    writeFileSync(file, Buffer.from(audio[i], 'base64'));
    const d = decode(file);
    decodedTotal += d.seconds;
    if (!d.ok || d.codec !== 'opus' || Math.abs(d.seconds - m.audioMs / 1000) > 1.5) bad.push(`#${i} ${d.codec || 'no codec'} decoded ${d.seconds.toFixed(1)} s, stored ${(m.audioMs / 1000).toFixed(1)} s ${d.errors}`);
  });
  check('a: every segment is a standalone Opus file that ffmpeg decodes, as long as its record says', bad.length === 0, bad.join(' ; '));
  const sumBytes = metas.reduce((n, m) => n + m.bytes, 0);
  const sumAudio = metas.reduce((n, m) => n + m.audioMs, 0);
  const kbps = (sumBytes * 8) / (rec.audioMs / 1000) / 1000;
  check('a: totals on the recording match its segments', sumBytes === rec.bytes && Math.abs(sumAudio - rec.audioMs) <= 50 && Math.abs(decodedTotal * 1000 - rec.audioMs) < 3000,
    `bytes ${sumBytes}/${rec.bytes}, audio ${sumAudio}/${rec.audioMs}, decoded ${(decodedTotal * 1000).toFixed(0)}`);
  measure('a: size is consistent with about 12 kbps of kept audio', kbps >= 8 && kbps <= 15, `${kbps.toFixed(1)} kbps, ${(rec.bytes / 1024).toFixed(0)} KB for ${(rec.audioMs / 1000).toFixed(0)} s, ${(kbps * 3600 / 8 / 1024).toFixed(1)} MB per hour`);

  // Rebuild the wall-clock picture from the timelines: which stretches were recorded and which were skipped.
  for (const m of metas) {
    m.timeline.forEach((e, k) => {
      const nextT = k + 1 < m.timeline.length ? m.timeline[k + 1].t : m.audioMs / 1000;
      kept.push([e.wall, e.wall + (nextT - e.t) * 1000]);
    });
  }
  kept.sort((x, y) => x[0] - y[0]);
  for (let i = 1; i < kept.length; i++) if (kept[i][0] - kept[i - 1][1] > 5000) skipped.push([kept[i - 1][1], kept[i][0]]);
  const longest = skipped.reduce((best, s) => (s[1] - s[0] > best[1] - best[0] ? s : best), [0, 0]);
  const from = (longest[0] - rec.createdAt) / 1000, to = (longest[1] - rec.createdAt) / 1000;
  measure('a: the timelines show one long skipped stretch where the fixture is silent (42 to 62 s in)', longest[1] - longest[0] >= 12000 && from >= 42 && from <= 50 && to >= 58 && to <= 66,
    `skipped ${from.toFixed(1)} s to ${to.toFixed(1)} s after the start; ${skipped.length} skipped stretch(es)`);
  check('a: every segment timeline starts at {t:0, wall:startWall} and stays inside the recording', metas.every((m) => m.timeline[0].t === 0 && m.timeline[0].wall === m.startWall && m.startWall >= rec.createdAt - 1000 && m.endWall <= rec.endedAt + 1000));
});

await part('b: cloud transcription', async () => {
  if (!recId) throw new Error('no recording from part a');
  const keyInput = page.locator('#transcribe-panel input[data-setting="key_groq"]');
  await keyInput.fill(GROQ_KEY);
  await page.click('#transcribe-panel [data-action="test-key"]');
  await page.waitForFunction(() => document.querySelector('#transcribe-panel .key-result')?.textContent.includes('This key works'), null, { timeout: 15000 });
  await page.click('#transcribe-btn');
  await page.waitForFunction(() => document.querySelector('#transcribe-panel .chip')?.textContent === 'Transcribed', null, { timeout: 60000 });
  await page.waitForSelector('#doc-panel .para');

  const n = data.metas.length;
  const names = groq.uploads.map((u) => u.filename).sort();
  check('b: each stored segment was uploaded exactly once, as its own file', groq.uploads.length === n && names.every((name, i) => name === `segment-${String(i + 1).padStart(4, '0')}.webm`), j(names));
  check('b: the first segment went alone and the key was sent only as a bearer token', groq.uploads[0]?.segNo === 1 && [...groq.auth].every((a) => a === `Bearer ${GROQ_KEY}`), j([...groq.auth].map((a) => a.slice(0, 10))));
  check('b: uploads asked for timed output from the default Groq model', groq.uploads.every((u) => u.model === 'whisper-large-v3-turbo' && u.format === 'verbose_json'), j(groq.uploads.map((u) => [u.model, u.format])));
  measure('b: each uploaded file was decodable on the receiving side', groq.uploads.every((u) => u.seconds > 1), j(groq.uploads.map((u) => +u.seconds.toFixed(1))));

  // What is on screen, in the order it is on screen.
  const paras = await page.$$eval('#doc-panel .para', (els) => els.map((el) => ({ time: el.querySelector('.para-time')?.textContent || '', text: el.querySelector('.para-text')?.textContent || '' })));
  const seen = paras.flatMap((p) => [...p.text.matchAll(/Part (\d+) line (\d+)/g)].map((m) => Number(m[1]) * 10 + Number(m[2])));
  const expected = Array.from({ length: n }, (_, i) => [1, 2, 3].map((k) => (i + 1) * 10 + k)).flat();
  check('b: the transcript on screen is in time order although answers arrived out of order', j(seen) === j(expected), `seen ${j(seen)}`);
  check('b: every paragraph has a clock time that plays from there', paras.length >= 2 && paras.every((p) => /^\d{1,2}:\d{2}\s[AP]M$/.test(p.time)) && await page.locator('#doc-panel button.para-time').count() === paras.length, j(paras.map((p) => p.time)));

  const after = await readRecording(page, recId, false);
  const items = after.parts.flatMap((p) => p.items);
  const rec = after.rec;
  check('b: one transcript part per segment, recording marked done', after.parts.length === n && rec.transcript.status === 'done' && rec.transcript.engine === 'cloud' && rec.transcript.provider === 'groq' && rec.transcript.segmentsDone === n, j(rec.transcript));
  check('b: item times never go backwards', items.every((it, i) => it.endWall >= it.startWall && (i === 0 || it.startWall >= items[i - 1].startWall)));
  check('b: every item lies inside the recording window', items.length === n * 3 && items.every((it) => it.startWall >= rec.createdAt && it.endWall <= rec.endedAt + 500), `${items.length} items`);
  const insideKept = (t) => kept.some(([from, to]) => t >= from - 300 && t <= to + 300);
  const overlapsSkipped = (it) => skipped.some(([from, to]) => it.startWall < to - 300 && it.endWall > from + 300);
  const strays = items.filter((it) => !insideKept(it.startWall) || !insideKept(it.endWall) || overlapsSkipped(it));
  check('b: no item starts, ends or runs through skipped silence', skipped.length >= 1 && strays.length === 0,
    strays.map((it) => `${((it.startWall - rec.createdAt) / 1000).toFixed(1)}-${((it.endWall - rec.createdAt) / 1000).toFixed(1)} s`).join(', '));
  const paragraphs = await page.evaluate(async (id) => (await import('/js/stt/index.js')).getParagraphs(id), recId);
  check('b: paragraphs break at the skipped silence', paragraphs.length === paras.length && skipped.every(([from, to]) => paragraphs.some((p, i) => i > 0 && paragraphs[i - 1].endWall <= from + 300 && p.startWall >= to - 300)),
    `${paragraphs.length} paragraphs`);
  check('b: the Groq key is not on the page', !(await page.evaluate(() => document.body.innerText)).includes(GROQ_KEY));
});

await part('c: AI sermon notes', async () => {
  if (!recId) throw new Error('no recording from part a');
  await page.click('.app-nav a[href="#/settings"]');
  await page.waitForSelector('select[data-setting="notesBackend"]');
  await page.selectOption('select[data-setting="notesBackend"]', 'anthropic');
  const keyInput = page.locator('#settings-notes input[data-setting="key_anthropic"]');
  await keyInput.waitFor();
  await keyInput.fill(CLAUDE_KEY);
  await page.click('#settings-notes [data-action="test-key"]');
  await page.waitForFunction(() => document.querySelector('#settings-notes .key-result')?.textContent.includes('This key works'), null, { timeout: 15000 });
  check('c: the Claude key is saved and tested from Settings', claude.models === 1 && /Claude/.test(await page.innerText('#notes-using')), await page.innerText('#notes-using'));
  await page.goBack();
  await hashIs(page, /^#\/recording\/rec_/);
  await page.waitForSelector('#notes-btn:not([disabled])');
  const line = await page.innerText('#notes-backend');
  check('c: the Notes panel names Claude and the sermon sections before anything is sent', /^Written by Claude/.test(line) && line.includes('scripture references, main points and quotes'), line);
  await page.click('#notes-btn');
  await page.waitForFunction(() => document.querySelector('#notes-panel .chip')?.textContent === 'Notes ready', null, { timeout: 30000 });
  await page.waitForSelector('#doc-panel .doc-h2');

  const sent = claude.requests[0] || {};
  const paraCount = await page.evaluate(async (id) => (await (await import('/js/stt/index.js')).getParagraphs(id)).length, recId);
  check('c: one request to Claude, carrying every paragraph with its id', claude.requests.length === 1 && sent.paragraphs === paraCount && sent.model === 'claude-opus-5-6' && sent.kindMentioned, j(claude.requests));
  check('c: the Claude key went only in the x-api-key header', [...claude.keys].every((k) => k === CLAUDE_KEY));

  const notesTab = await page.innerText('#doc-panel');
  const want = claude.notes;
  check('c: the Notes tab opens by itself and shows the title the AI wrote', await page.getAttribute('#tab-notes', 'aria-selected') === 'true' && (await page.innerText('#notes-title-line')) === want.title, notesTab.slice(0, 80));
  check('c: Notes tab shows the summary', notesTab.includes('Summary') && notesTab.includes(want.summary));
  check('c: Notes tab shows the scripture references', notesTab.includes('Scripture references') && notesTab.includes('Hebrews 6:19') && notesTab.includes('Romans 15:13'));
  check('c: Notes tab shows the main points as a numbered list', notesTab.includes('Main points') && await page.locator('#doc-panel ol.doc-list li').count() === 2 && want.sermon.main_points.every((p) => notesTab.includes(p.text)));
  check('c: Notes tab shows the quote, word for word from the transcript', notesTab.includes('Notable quotes') && notesTab.includes(`"${want.sermon.quotes[0].text}"`), want.sermon.quotes[0].text);
  await shots(page, 'sermon-notes');
  await page.click('#tab-transcript');
  await page.waitForSelector('#doc-panel .doc-h3');
  await shots(page, 'sermon-transcript');
  topicTitles = want.topics.map((t) => t.title);
  const headings = await page.$$eval('#doc-panel .doc-h3', (els) => els.map((el) => el.textContent));
  check('c: the transcript carries the topic headings', j(headings) === j(topicTitles), j(headings));
  const stored = (await readRecording(page, recId, false));
  check('c: notes are stored as AI sermon notes and the recording says so', stored.notes?.generated_by === 'ai' && stored.notes.backend === 'anthropic' && stored.notes.kind === 'sermon'
    && stored.notes.sermon.quotes.length === 1 && stored.rec.notes.status === 'done', j([stored.notes?.generated_by, stored.notes?.backend, stored.rec.notes]));
  check('c: the Claude key is not on the page', !(await page.evaluate(() => document.body.innerText)).includes(CLAUDE_KEY));
});

await part('d: exports from the Export menu', async () => {
  if (!recId || !topicTitles.length) throw new Error('needs the recording and notes from parts a to c');
  const stemOk = (name, ext) => new RegExp(`^Anchored-in-Hope_\\d{4}-\\d{2}-\\d{2}\\.${ext}$`).test(name);

  const docx = await exportVia(page, 'docx');
  const xml = run('unzip', ['-p', docx.file, 'word/document.xml'], { encoding: 'utf8' }).stdout || '';
  check('d: Word file downloads, named after the notes title', stemOk(docx.name, 'docx'), docx.name);
  check('d: the Word file unzips and holds the title, topic headings, verses and transcript', run('unzip', ['-t', docx.file]).status === 0
    && ['Anchored in Hope', ...topicTitles, 'Scripture references', 'Hebrews 6:19', 'Part 1 line 1'].every((s) => xml.includes(s)), `${xml.length} chars of document.xml`);
  check('d: topic headings are real Word headings', topicTitles.every((t) => new RegExp(`<w:pStyle w:val="Heading3"/>(?:(?!</w:p>).)*${t}`).test(xml)));
  await page.waitForSelector('.toast-success');
  check('d: a toast confirms the saved file by name', /^Saved Anchored-in-Hope_.+\.docx\.$/.test(await page.innerText('.toast-success .toast-text')));

  const pdf = await exportVia(page, 'pdf');
  const pdfBytes = readFileSync(pdf.file);
  const pdfText = run('pdftotext', [pdf.file, '-'], { encoding: 'utf8' });
  check('d: PDF downloads and starts with %PDF', stemOk(pdf.name, 'pdf') && pdfBytes.subarray(0, 5).toString() === '%PDF-' && pdfBytes.length > 2000, `${pdfBytes.length} bytes`);
  if (pdfText.status === 0) check('d: the PDF text is selectable and includes the topic headings', topicTitles.every((t) => pdfText.stdout.includes(t)) && pdfText.stdout.includes('Hebrews 6:19'));

  const md = await exportVia(page, 'md');
  const mdText = readFileSync(md.file, 'utf8');
  check('d: Markdown downloads with headings for title, sections and topics', stemOk(md.name, 'md') && mdText.startsWith('# Anchored in Hope') && mdText.includes('## Summary') && topicTitles.every((t) => mdText.includes(`### ${t}`)), mdText.slice(0, 120));

  const txt = await exportVia(page, 'txt');
  const txtText = readFileSync(txt.file, 'utf8');
  check('d: Text downloads with Windows line endings and the whole transcript', stemOk(txt.name, 'txt') && txtText.includes('\r\n') && txtText.includes('Hebrews 6:19')
    && (txtText.slice(txtText.indexOf('TRANSCRIPT')).match(/Part \d+ line \d+/g) || []).length === data.metas.length * 3, txt.name);

  const audio = await exportVia(page, 'audio');
  const d = decode(audio.file);
  const want = data.rec.audioMs / 1000;
  check('d: Audio downloads as one WebM file (not a zip)', /\.webm$/.test(audio.name), audio.name);
  measure('d: the joined audio decodes and is within 10% of the kept audio', d.ok && d.codec === 'opus' && Math.abs(d.seconds - want) <= want * 0.1, `decoded ${d.seconds.toFixed(1)} s, kept ${want.toFixed(1)} s ${d.errors}`);
  const size = readFileSync(audio.file).length;
  measure('d: joining did not re-encode (size stays close to the stored bytes)', Math.abs(size - data.rec.bytes) < data.rec.bytes * 0.1, `${size} vs ${data.rec.bytes}`);

  // Copy formatted is not a download: read the clipboard back.
  await page.click('#export-btn');
  await page.waitForSelector('dialog.dialog-menu[open]');
  await page.click('#export-copy');
  await page.waitForSelector('dialog.dialog-menu', { state: 'detached', timeout: 15000 });
  const clip = await page.evaluate(async () => {
    const items = await navigator.clipboard.read();
    const out = {};
    for (const type of items[0].types) out[type] = await (await items[0].getType(type)).text();
    return out;
  }).catch((err) => ({ error: String(err) }));
  check('d: Copy formatted puts headings on the clipboard as HTML and as plain text', /<h1[^>]*>Anchored in Hope<\/h1>/.test(clip['text/html'] || '') && (clip['text/plain'] || '').includes('Hebrews 6:19'), j(Object.keys(clip)));
});

await part('e: a reload keeps everything', async () => {
  if (!recId) throw new Error('no recording from part a');
  await page.reload();
  await page.waitForSelector('#player .player-play', { timeout: 20000 });
  await page.waitForSelector('#doc-panel .doc-h2');
  const chips = await page.$$eval('.detail-head .chip', (els) => els.map((el) => el.textContent));
  check('e: after a reload the recording shows Transcribed and Notes ready', chips.includes('Transcribed') && chips.includes('Notes ready'), j(chips));
  check('e: the notes are still there', (await page.innerText('#doc-panel')).includes('Hebrews 6:19') && (await page.innerText('#notes-title-line')) === 'Anchored in Hope');
  await page.click('#tab-transcript');
  await page.waitForSelector('#doc-panel .para');
  check('e: the transcript and its headings are still there', (await page.$$eval('#doc-panel .doc-h3', (els) => els.length)) === topicTitles.length
    && (await page.innerText('#doc-panel')).includes(`Part ${data.metas.length} line 3`));
  const total = await page.innerText('#player .player-total');
  check('e: the player shows the kept length', total === `00:${String(Math.round(data.rec.audioMs / 1000)).padStart(2, '0')}` || /^0[01]:\d\d$/.test(total), total);
  // Tapping a paragraph time after the silence must land in the audio after the silence, and play.
  await page.locator('#doc-panel button.para-time').last().click();
  await page.waitForFunction(() => document.querySelector('#player .player-play')?.getAttribute('aria-label') === 'Pause', null, { timeout: 10000 });
  await page.waitForTimeout(700);
  const now = (await page.innerText('#player .player-now')).split(':').reduce((n, p) => n * 60 + Number(p), 0);
  check('e: tapping the last paragraph time plays from late in the kept audio', now >= Math.round(data.rec.audioMs / 1000) - 20 && now <= Math.round(data.rec.audioMs / 1000), `player at ${now} s of ${Math.round(data.rec.audioMs / 1000)} s`);
  await page.click('#player .player-play');
  await page.click('.app-nav a[href="#/library"]');
  await page.waitForSelector('.rec-row');
  const row = await page.innerText(`.rec-row[data-id="${recId}"]`);
  check('e: the Library lists it with its chips', row.includes('Transcribed') && row.includes('Notes ready'), row.replace(/\s+/g, ' '));
  const after = await readRecording(page, recId, false);
  check('e: settings and keys persisted too', after.rec.transcript.status === 'done' && await page.evaluate(async () => {
    const s = await import('/js/core/settings.js');
    return s.getSetting('notesBackend') === 'anthropic' && s.hasKey('groq') && s.hasKey('anthropic');
  }));
});

await part('f: offline', async () => {
  const cached = await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    for (let i = 0; i < 100; i++) {
      const names = (await caches.keys()).filter((n) => n.startsWith('longhand-shell-'));
      if (names.length && navigator.serviceWorker.controller && await (await caches.open(names[0])).match(new URL('index.html', location.href).href)) return (await (await caches.open(names[0])).keys()).length;
      await new Promise((r) => setTimeout(r, 200));
    }
    return 0;
  });
  check('f: the service worker has installed and cached the app shell', cached > 40, `${cached} files`);
  await context.setOffline(true);
  await page.goto(`${origin}/#/`);
  await page.reload();
  await page.waitForSelector('#record-btn', { timeout: 20000 });
  check('f: with no connection the app shell loads', await page.innerText('.brand-name') === 'Longhand' && await page.evaluate(() => navigator.onLine === false));
  await page.click('#record-btn');
  await page.waitForSelector('#timer', { timeout: 20000 });
  await timerAtLeast(page, 6, 20000);
  await page.click('#stop-btn');
  await hashIs(page, /^#\/recording\/rec_/);
  const offlineId = await recIdOf(page);
  await page.waitForSelector('#player .player-play');
  const off = await readRecording(page, offlineId);
  const file = join(OUT, 'offline-segment.webm');
  writeFileSync(file, Buffer.from(off.audio[0] || '', 'base64'));
  const d = decode(file);
  check('f: a new recording can be made offline and its audio decodes', offlineId !== recId && off.rec.status === 'done' && off.metas.length === 1 && d.ok && d.seconds >= 4, `${off.metas.length} segment(s), ${d.seconds.toFixed(1)} s ${d.errors}`);
  check('f: offline, the Transcribe panel still opens and offers the on-device choice', await page.isVisible('#transcribe-btn') && await page.locator('#transcribe-panel input[value="device"]').count() === 1);
  await page.click('.app-nav a[href="#/library"]');
  await page.waitForSelector(`.rec-row[data-id="${offlineId}"]`);
  check('f: offline, the Library opens and lists both recordings', await page.locator('.rec-row').count() === 2);
  await context.setOffline(false);
  shortSegment = { id: offlineId, audioMs: off.metas[0].audioMs, bytes: off.metas[0].bytes, seconds: d.seconds };
});

await part('g: a 20 hour day', async () => {
  if (!shortSegment) throw new Error('needs the short recording from part f');
  const PARTS = 240;
  const made = await page.evaluate(async ({ fromId, PARTS }) => {
    const db = await import('/js/core/db.js');
    const seg = await db.getSegment(fromId, 0);
    const id = 'rec_scale_20h';
    const createdAt = Date.now() - 20 * 3600 * 1000;
    const step = (20 * 3600 * 1000) / PARTS;                    // one part every five minutes of the day
    const words = 'the team talked through the plan for the week and agreed who would follow up on each item before the next meeting so nothing is missed'.split(' ');
    for (let i = 0; i < PARTS; i++) {
      const startWall = Math.round(createdAt + i * step);
      await db.putSegment({ recId: id, idx: i, startWall, endWall: startWall + seg.audioMs, audioMs: seg.audioMs, bytes: seg.bytes, mime: seg.mime, timeline: [{ t: 0, wall: startWall }], truncated: false, data: seg.data.slice(0) });
      const text = Array.from({ length: 40 }, (_, k) => words[(i + k) % words.length]).join(' ');
      await db.putTranscriptPart({ recId: id, segIdx: i, engine: 'cloud', provider: 'groq', model: 'whisper-large-v3-turbo', at: Date.now(),
        items: [{ startWall: startWall + 200, endWall: startWall + seg.audioMs - 200, text: `Hour ${Math.floor(i / 12)} part ${i + 1}. ${text}.`, speaker: null }] });
    }
    const now = Date.now();
    await db.putRecording({
      id, title: 'A very long day', kind: 'meeting', mode: 'allday', createdAt, endedAt: now, status: 'done', elapsedMs: now - createdAt,
      audioMs: seg.audioMs * PARTS, bytes: seg.bytes * PARTS, mime: seg.mime, bitrate: 12000, skipSilence: true, segmentCount: PARTS, gaps: [], heartbeatAt: now, source: 'web',
      transcript: { status: 'done', engine: 'cloud', provider: 'groq', model: 'whisper-large-v3-turbo', segmentsDone: PARTS, updatedAt: now, error: null },
      notes: { status: 'none', backend: null, model: null, updatedAt: now, error: null },
    });
    return { id, audioMs: seg.audioMs * PARTS, bytes: seg.bytes * PARTS };
  }, { fromId: shortSegment.id, PARTS });

  await page.evaluate(() => { location.hash = '#/'; });
  await page.waitForSelector('#record-btn');
  let t = Date.now();
  await page.click('.app-nav a[href="#/library"]');
  await page.waitForSelector(`.rec-row[data-id="${made.id}"]`);
  const libraryMs = Date.now() - t;
  await page.screenshot({ path: join(SHOTS, 'journey-library-1280.png') });
  measure('g: the Library opens in under 3 s with a 240-part recording in it', libraryMs < 3000, `${libraryMs} ms`);
  t = Date.now();
  await page.click(`.rec-row[data-id="${made.id}"] .rec-link`);
  await page.waitForSelector('#doc-panel .para');
  await page.waitForSelector('#player .player-play');
  const detailMs = Date.now() - t;
  measure('g: the recording opens (player and transcript) in under 3 s', detailMs < 3000, `${detailMs} ms`);
  await page.screenshot({ path: join(SHOTS, 'journey-long-day-1280.png') });
  const drawn = await page.locator('#doc-panel .para').count();
  check('g: the transcript is drawn a page at a time', drawn === 200 && await page.isVisible('#show-more'), `${drawn} paragraphs drawn`);
  await page.click('#show-more');
  check('g: Show more draws the rest', await page.locator('#doc-panel .para').count() === PARTS);
  const heap = await page.evaluate(() => { globalThis.gc?.(); return performance.memory ? performance.memory.usedJSHeapSize : null; });
  if (heap === null) console.log('ok - g: (performance.memory is not available in this browser, memory not measured)');
  else measure('g: memory stays reasonable with the long recording open', heap < 120 * 1024 * 1024, `${(heap / 1024 / 1024).toFixed(1)} MB of JavaScript heap`);

  const doc = await page.evaluate(async (id) => {
    const ex = await import('/js/export/index.js');
    const t0 = performance.now();
    const model = await ex.buildDocModel(id);
    const t1 = performance.now();
    const md = await (await ex.exportFile(id, 'md')).blob.text();
    return { modelMs: Math.round(t1 - t0), mdMs: Math.round(performance.now() - t1), paragraphs: model.blocks.filter((b) => b.type === 'p').length, mdWords: md.split(/\s+/).length, first: md.slice(0, 40) };
  }, made.id);
  measure('g: buildDocModel and the Markdown export complete for the whole day', doc.paragraphs === PARTS && doc.mdWords > PARTS * 40 && doc.modelMs < 3000 && doc.mdMs < 3000, j(doc));

  const joined = await exportVia(page, 'audio');
  const d = decode(joined.file);
  const want = made.audioMs / 1000;
  measure('g: exportAudio joins all 240 parts into one valid file', /\.webm$/.test(joined.name) && d.ok && d.codec === 'opus' && Math.abs(d.seconds - want) <= want * 0.1, `${joined.name}: decoded ${d.seconds.toFixed(0)} s, expected ${want.toFixed(0)} s ${d.errors}`);
  const heapAfter = await page.evaluate(() => { globalThis.gc?.(); return performance.memory ? performance.memory.usedJSHeapSize : null; });
  if (heapAfter !== null) measure('g: memory is still reasonable after the audio export', heapAfter < 160 * 1024 * 1024, `${(heapAfter / 1024 / 1024).toFixed(1)} MB`);

  // Basic notes over the whole day: no AI, and the long gaps between parts become timed sections.
  const basic = await page.evaluate(async (id) => {
    const notes = await import('/js/notes/index.js');
    const t0 = performance.now();
    const out = await notes.generateNotes(id, { backend: 'basic' });
    return { ms: Math.round(performance.now() - t0), topics: out.topics.length, by: out.generated_by };
  }, made.id);
  measure('g: basic notes section the whole day without an AI call', basic.by === 'basic' && basic.topics >= 100 && basic.ms < 3000 && claude.requests.length === 1, j(basic));
});

// Optional and slow (about two minutes, 110 MB of disk): a 20 hour day at its true size. Run with
//   LONGHAND_HEAVY=1 node tests/e2e.spec.mjs
// The 240 parts are one five-minute Opus file made by ffmpeg at the recorder's bit rate, stored 240 times.
if (process.env.LONGHAND_HEAVY === '1') await part('h: a 20 hour day at full size', async () => {
  const PARTS = 240;
  const five = join(OUT, 'five-minutes.webm');
  const made = run('ffmpeg', ['-v', 'error', '-y', '-stream_loop', '-1', '-i', join(here, 'fixtures', 'sermon.wav'), '-t', '300', '-ac', '1', '-ar', '48000', '-c:a', 'libopus', '-b:a', '12k', '-application', 'voip', five], { encoding: 'utf8' });
  if (made.status !== 0) throw new Error(`ffmpeg could not make the five-minute file: ${made.stderr}`);
  const partBytes = readFileSync(five).length;
  await context.route('**/__five-minutes.webm', (route) => route.fulfill({ path: five, contentType: 'audio/webm' }));
  const stored = await page.evaluate(async ({ PARTS }) => {
    const db = await import('/js/core/db.js');
    const buf = await (await fetch('/__five-minutes.webm')).arrayBuffer();
    const id = 'rec_heavy_20h';
    const createdAt = Date.now() - 20 * 3600 * 1000;
    const t0 = performance.now();
    for (let i = 0; i < PARTS; i++) {
      const startWall = createdAt + i * 300000;
      await db.putSegment({ recId: id, idx: i, startWall, endWall: startWall + 300000, audioMs: 300000, bytes: buf.byteLength, mime: 'audio/webm;codecs=opus', timeline: [{ t: 0, wall: startWall }], truncated: false, data: buf.slice(0) });
    }
    const now = Date.now();
    await db.putRecording({
      id, title: 'Twenty hours at full size', kind: 'other', mode: 'allday', createdAt, endedAt: now, status: 'done', elapsedMs: now - createdAt,
      audioMs: 300000 * PARTS, bytes: buf.byteLength * PARTS, mime: 'audio/webm;codecs=opus', bitrate: 12000, skipSilence: false, segmentCount: PARTS, gaps: [], heartbeatAt: now, source: 'web',
      transcript: { status: 'none', engine: null, provider: null, model: null, segmentsDone: 0, updatedAt: now, error: null },
      notes: { status: 'none', backend: null, model: null, updatedAt: now, error: null },
    });
    return { id, writeMs: Math.round(performance.now() - t0), usage: (await db.storageInfo()).usage };
  }, { PARTS });
  measure('h: 20 hours of audio is stored on the device', stored.usage === null || stored.usage > partBytes * PARTS * 0.9, `${(partBytes * PARTS / 1048576).toFixed(0)} MB of audio (${(partBytes / 1024).toFixed(0)} KB per five minutes), written in ${(stored.writeMs / 1000).toFixed(1)} s`);

  let t = Date.now();
  await page.evaluate((id) => { location.hash = `#/recording/${id}`; }, stored.id);
  await page.waitForFunction(() => document.querySelector('#player .player-total')?.textContent === '20:00:00', null, { timeout: 20000 });
  measure('h: the recording opens and the player shows 20:00:00', Date.now() - t < 3000, `${Date.now() - t} ms`);
  // Jump to the middle of the day and play: only that one five-minute file may be loaded.
  await page.evaluate(() => { const r = document.querySelector('#player .player-range'); r.value = String(10 * 3600 + 90); r.dispatchEvent(new Event('change', { bubbles: true })); });
  // The tap comes straight after the slider move, while that file is still being read from storage.
  await page.click('#player .player-play');
  await page.waitForFunction(() => document.querySelector('#player .player-play')?.getAttribute('aria-label') === 'Pause'
    && /^10:01:3[1-9]$/.test(document.querySelector('#player .player-now')?.textContent || ''), null, { timeout: 15000 });
  check('h: moving the slider to the tenth hour and pressing Play plays from there', true);
  await page.click('#player .player-play');
  const heapOpen = await page.evaluate(() => { globalThis.gc?.(); return performance.memory?.usedJSHeapSize ?? null; });

  t = Date.now();
  await page.click('#export-btn');
  await page.waitForSelector('dialog.dialog-menu[open]');
  const [download] = await Promise.all([page.waitForEvent('download', { timeout: 300000 }), page.click('#export-audio')]);
  const file = join(OUT, download.suggestedFilename());
  await download.saveAs(file);
  const exportMs = Date.now() - t;
  const heapPeak = await page.evaluate(() => performance.memory?.usedJSHeapSize ?? null);
  const heapAfter = await page.evaluate(() => { globalThis.gc?.(); return performance.memory?.usedJSHeapSize ?? null; });
  const size = readFileSync(file).length;
  measure('h: the whole day exports as one WebM file of about the same size', /\.webm$/.test(file) && Math.abs(size - partBytes * PARTS) < partBytes * PARTS * 0.05, `${(size / 1048576).toFixed(1)} MB in ${(exportMs / 1000).toFixed(1)} s`);
  if (heapAfter !== null) measure('h: nothing from a 100 MB export stays in memory', heapAfter < 60 * 1048576,
    `${(heapOpen / 1048576).toFixed(0)} MB before, ${(heapPeak / 1048576).toFixed(0)} MB right after (not yet collected), ${(heapAfter / 1048576).toFixed(0)} MB once the browser has collected`);
  const last = run('sh', ['-c', `ffprobe -v error -select_streams a:0 -show_entries packet=pts_time -of csv=p=0 "${file}" | tail -n 1`], { encoding: 'utf8' });
  const lastPts = Number((last.stdout || '').trim().replace(',', ''));
  measure('h: the joined file runs for 20 hours', Math.abs(lastPts - 72000) < 720, `last audio packet at ${(lastPts / 3600).toFixed(2)} h`);
  // Decode a minute at the start, in the middle (which needs the file's index to seek) and at the end.
  const windows = [0, 36000, 71900].map((ss) => run('ffmpeg', ['-v', 'error', '-ss', String(ss), '-i', file, '-t', '60', '-ac', '1', '-ar', '16000', '-f', 's16le', '-']));
  measure('h: the joined file decodes at the start, the middle and the end', windows.every((w) => w.status === 0 && w.stdout.length > 32000 * 50 && !String(w.stderr).trim()),
    windows.map((w) => `${(w.stdout.length / 32000).toFixed(0)} s`).join(', ') + ' decoded ' + windows.map((w) => String(w.stderr).trim().slice(0, 80)).join(' '));
  await page.evaluate(async (id) => { const db = await import('/js/core/db.js'); await db.deleteRecording(id); }, stored.id);
});

const csp = await page.evaluate(() => window.__csp).catch(() => []);
check('main journey: no Content-Security-Policy violations', csp.length === 0, csp.join(' | '));
await context.close();
await browser.close();

// =====================================================================================================
// Second run: the browser is killed outright in the middle of a recording, then opened again.
// =====================================================================================================

await part('e2: killed mid-recording', async () => {
  const profile = join(OUT, 'profile');
  mkdirSync(profile, { recursive: true });
  const open = async () => {
    const ctx = await chromium.launchPersistentContext(profile, { args: MIC_ARGS, viewport: { width: 390, height: 844 }, permissions: ['microphone'], locale: 'en-US', timezoneId: 'America/New_York' });
    await prepare(ctx);
    return ctx;
  };

  let ctx = await open();
  let p = ctx.pages()[0] || await ctx.newPage();
  await p.goto(`${origin}/`);
  await skipWelcome(p);
  await p.click('#record-btn');
  await p.waitForSelector('#timer', { timeout: 20000 });
  await timerAtLeast(p, 9, 25000);
  const liveId = await p.evaluate(async () => (await import('/js/recorder/index.js')).getRecorder().current?.id);

  // SIGKILL to the browser process: no unload handlers, no flush, the way a crash or a dead battery ends it.
  // The process is found by the profile folder this run created, so it can only be the browser started here.
  let how = 'browser process killed';
  try {
    const ps = run('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' }).stdout || '';
    const line = ps.split('\n').find((l) => l.includes(`--user-data-dir=${profile}`) && !l.includes('--type='));
    const pid = Number(line?.trim().split(/\s+/)[0]);
    if (!pid) throw new Error('browser process not found');
    const closed = new Promise((resolve) => ctx.once('close', resolve));
    process.kill(pid, 'SIGKILL');
    await Promise.race([closed, sleep(8000)]);
  } catch (err) {
    how = `page closed without unload: ${String(err.message || err).slice(0, 60)}`;
    await p.close({ runBeforeUnload: false }).catch(() => {});
    await ctx.close().catch(() => {});
  }
  await sleep(500);

  ctx = await open();
  p = ctx.pages()[0] || await ctx.newPage();
  watch(p, '[after kill]');
  await p.goto(`${origin}/`);
  await p.waitForSelector('.notice', { timeout: 20000 });
  const notice = await p.innerText('.notice-text');
  check(`e2: after the kill (${how}) a notice says what was saved`, /^A recording was interrupted at \d{1,2}:\d{2} [AP]M\. What was captured is saved\.$/.test(notice), notice);
  await p.click('.notice a');
  await hashIs(p, /^#\/recording\/rec_/);
  const id = await recIdOf(p);
  await p.waitForSelector('#player .player-play');
  const got = await readRecording(p, id);
  check('e2: the interrupted recording is the one that was live, now finished with an open gap', id === liveId && got.rec.status === 'done' && got.rec.gaps.length === 1 && got.rec.gaps[0].resumedAt === null && got.looseChunks.length === 0,
    j([id === liveId, got.rec.status, got.rec.gaps]));
  const file = join(OUT, 'recovered-segment.webm');
  writeFileSync(file, Buffer.from(got.audio[0] || '', 'base64'));
  const d = decode(file);
  measure('e2: what was captured before the kill decodes (at most a few seconds lost)', got.metas.length >= 1 && got.metas[0].truncated === true && d.ok && d.seconds >= 5, `${d.seconds.toFixed(1)} s recovered of about 9 s ${d.errors}`);
  await p.click('#player .player-play');
  await p.waitForFunction(() => document.querySelector('#player .player-now')?.textContent !== '00:00', null, { timeout: 10000 });
  check('e2: the recovered recording plays in the player', await p.getAttribute('#player .player-play', 'aria-label') === 'Pause');
  await p.click('#player .player-play');
  const chips = await p.$$eval('.detail-head .chip', (els) => els.map((el) => el.textContent));
  check('e2: the recording is marked as interrupted', chips.includes('1 interruption'), j(chips));
  await p.reload();
  await p.waitForSelector('#player .player-play');
  check('e2: the notice is shown once, not on every start', await p.locator('.notice').count() === 0);
  await ctx.close();
});

server.close();
check('no console errors in any run', problems.length === 0, problems.slice(0, 6).join(' | '));
console.log(`\nfiles from this run: ${OUT}`);
console.log(failures ? `${failures} check(s) failed` : 'all end-to-end checks passed');
process.exit(failures ? 1 : 0);
