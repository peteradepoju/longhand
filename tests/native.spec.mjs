// Native module checks. Run: node tests/native.spec.mjs   (about fifteen seconds)
// Prints one line per check and exits non-zero when any check fails.
//
// What is real here: www/js/recorder/native-recorder.js running in Chromium against the real IndexedDB layer,
// and real AAC (ADTS) audio made with ffmpeg from tests/fixtures/meeting.wav.
// What is faked: the phone. globalThis.Capacitor and its RecorderBridge plugin are a stand-in written in this
// file, and the "files on the phone" are served by Playwright request interception. So this proves the web side
// of the bridge, NOT the Swift or Kotlin. Those are only checked structurally at the end (the files exist, hold
// the expected pieces and their brackets balance). CI compiles them on every push; nothing here does.
// Two pieces of them are checked properly, because they were written without a phone to try them on and a
// small mistake in either would be expensive: see silenceCheck and adtsCheck below.
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../scripts/serve.mjs';

// Playwright is installed globally on the build machine; require finds it there and in a local install.
const { chromium } = createRequire(import.meta.url)('playwright');

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const WAV = join(here, 'fixtures', 'meeting.wav');
const GAPS = join(here, 'fixtures', 'gaps.wav');
const SCRATCH = process.env.LONGHAND_SCRATCH || mkdtempSync(join(tmpdir(), 'longhand-native-'));
mkdirSync(SCRATCH, { recursive: true });

let failed = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`ok - ${name}${detail ? ' (' + detail + ')' : ''}`);
  else { failed++; console.log(`FAIL - ${name}${detail ? ' :: ' + String(detail).slice(0, 600) : ''}`); }
}
const run = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

// ---------------------------------------------------------------- real AAC files, as the phone would write them

/** Cut [from, from+len] seconds of the fixture into a 16 kHz mono ADTS AAC file. Returns { file, bytes, audioMs }. */
function makeAac(name, from, len) {
  const file = join(SCRATCH, name);
  const r = run('ffmpeg', ['-hide_banner', '-v', 'error', '-y', '-ss', String(from), '-t', String(len), '-i', WAV,
    '-ac', '1', '-ar', '16000', '-c:a', 'aac', '-b:a', '16k', '-f', 'adts', file]);
  if (r.status !== 0) throw new Error('ffmpeg could not make ' + name + ': ' + r.stderr);
  return { file, bytes: statSync(file).size, audioMs: probeMs(file) };
}

function probeMs(file) {
  const p = run('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'packet=pts_time,duration_time', '-of', 'json', file]);
  const packets = JSON.parse(p.stdout || '{}').packets || [];
  const last = packets[packets.length - 1];
  return last ? Math.round((Number(last.pts_time) + Number(last.duration_time)) * 1000) : 0;
}

/** Is this buffer a standalone AAC file that ffmpeg decodes without complaint? */
function decodes(name, b64) {
  const file = join(SCRATCH, name);
  writeFileSync(file, Buffer.from(b64, 'base64'));
  const p = run('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name,channels,sample_rate', '-of', 'json', file]);
  const d = run('ffmpeg', ['-hide_banner', '-v', 'error', '-i', file, '-f', 'null', '-']);
  const stream = JSON.parse(p.stdout || '{}').streams?.[0] || {};
  return { ok: p.status === 0 && d.status === 0 && !d.stderr.trim(), codec: stream.codec_name, channels: stream.channels, rate: Number(stream.sample_rate), ms: probeMs(file) };
}

// ---------------------------------------------------------------- the stand-in phone

// Runs in the page before any module. State lives in localStorage so it survives a reload, the way the native
// recorder survives the web view being thrown away.
function fakeCapacitor() {
  const KEY = '__fakeNative';
  let S = null;
  try { S = JSON.parse(localStorage.getItem(KEY)); } catch {}
  S = S || { state: 'idle', startedAt: 0, finished: [], deleted: [], calls: [], failStart: null, onStop: null };
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(S)); } catch {} };
  const listeners = {};
  const emit = (name, data) => (listeners[name] || []).forEach((cb) => cb(data));
  const plugin = {
    async start(opts) {
      S.calls.push(['start', opts]);
      if (S.failStart) { save(); throw Object.assign(new Error(S.failStart.message), { code: S.failStart.code }); }
      if (S.state !== 'idle') { save(); throw Object.assign(new Error('A recording is already running.'), { code: 'ALREADY_RECORDING' }); }
      S.state = 'recording'; S.startedAt = Date.now(); save();
      return { startedAt: S.startedAt };
    },
    async pause() { S.calls.push(['pause']); S.state = 'paused'; save(); return {}; },
    async resume() { S.calls.push(['resume']); S.state = 'recording'; save(); return {}; },
    // Like the real thing, stop closes the last file. No event is sent for it here, on purpose: the web side
    // must find it through listSegments.
    async stop() { S.calls.push(['stop']); if (S.onStop) { S.finished.push(S.onStop); S.onStop = null; } S.state = 'idle'; save(); return {}; },
    async getStatus() {
      const running = S.state !== 'idle';
      return { state: S.state, elapsedMs: running ? Date.now() - S.startedAt : 0, startedAt: running ? S.startedAt : 0 };
    },
    async listSegments() { S.calls.push(['listSegments']); save(); return { segments: S.finished.map((s) => ({ ...s })) }; },
    async deleteSegment({ uri }) { S.calls.push(['deleteSegment', uri]); S.deleted.push(uri); S.finished = S.finished.filter((s) => s.uri !== uri); save(); return {}; },
    addListener(name, cb) { (listeners[name] = listeners[name] || []).push(cb); return { remove: async () => {} }; },
  };
  window.__native = {
    get S() { return S; }, save, emit,
    close(seg) { S.finished.push(seg); save(); emit('segmentClosed', seg); },
  };
  window.Capacitor = {
    isNativePlatform: () => true,
    convertFileSrc: (uri) => String(uri).replace('file://', location.origin + '/_capacitor_file_'),
    Plugins: { RecorderBridge: plugin },
  };
}

const FOLDER = 'file:///var/mobile/Containers/Data/Application/TEST/Library/Application%20Support/Recordings/';

/** What the plugin reports for one finished file. */
function segPayload(aac, name, startWall, extra = {}) {
  return { uri: FOLDER + name, startWall, endWall: startWall + aac.audioMs, audioMs: aac.audioMs, bytes: aac.bytes, mime: 'audio/aac', truncated: false, ...extra };
}

async function newContext(browser, base, files) {
  const context = await browser.newContext();
  await context.addInitScript(fakeCapacitor);
  // The "phone storage": Capacitor.convertFileSrc() URLs answered with the real AAC bytes.
  await context.route('**/_capacitor_file_/**', (route) => {
    const name = basename(new URL(route.request().url()).pathname);
    const file = files[name];
    if (!file) return route.fulfill({ status: 404, body: 'not found' });
    return route.fulfill({ status: 200, contentType: 'audio/aac', body: readFileSync(file) });
  });
  await context.route('**/__native_test.html', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>native test</title>' }));
  return context;
}

/** A blank page on the app's origin with the recorder loaded and every event logged into window.T.log. */
async function openPage(context, base, label) {
  const page = context.pages()[0] || await context.newPage();
  if (!page.__wired) {
    page.__wired = true;
    page.on('pageerror', (err) => console.log(`# [${label}] page error: ${err.message}`));
    // The "errors" scenario asks for a file that is not there on purpose; those two messages are expected.
    const expected = (text) => label === 'errors' && (/seg-404\.aac/.test(text) || /status of 404/.test(text));
    page.on('console', (msg) => { if (msg.type() === 'error' && !expected(msg.text())) console.log(`# [${label}] console error: ${msg.text()}`); });
  }
  await page.goto(`${base}/__native_test.html`);
  await page.evaluate(async () => {
    const settings = await import('/js/core/settings.js');
    await settings.loadSettings();
    const { getRecorder } = await import('/js/recorder/index.js');
    const db = await import('/js/core/db.js');
    const recorder = getRecorder();
    const log = [];
    for (const evt of ['state', 'tick', 'level', 'segment', 'interrupted', 'resumed', 'error']) {
      recorder.on(evt, (p) => log.push({ evt, at: Date.now(), ...(evt === 'error' ? { message: p?.error?.message } : p) }));
    }
    const b64 = (buf) => { let s = ''; const u = new Uint8Array(buf); for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode(...u.subarray(i, i + 0x8000)); return btoa(s); };
    window.T = {
      recorder, db, log,
      waitFor: (pred, ms = 5000) => new Promise((resolve, reject) => {
        const t0 = Date.now();
        const tick = () => { let v; try { v = pred(); } catch {} if (v) resolve(v); else if (Date.now() - t0 > ms) reject(new Error('timed out waiting')); else setTimeout(tick, 25); };
        tick();
      }),
      segments: async (recId) => {
        const metas = await db.listSegmentMeta(recId);
        const out = [];
        for (const m of metas) { const full = await db.getSegment(recId, m.idx); out.push({ ...m, dataBytes: full.data.byteLength, b64: b64(full.data) }); }
        return out;
      },
    };
  });
  return page;
}

// ---------------------------------------------------------------- scenarios

async function scenarioLive(browser, base, aac) {
  const files = { 'seg-1.aac': aac.a.file, 'seg-2.aac': aac.b.file, 'seg-3.aac': aac.c.file };
  const context = await newContext(browser, base, files);
  const page = await openPage(context, base, 'live');

  const kind = await page.evaluate(() => T.recorder.constructor.name);
  check('getRecorder() gives the native recorder when Capacitor reports a native platform', kind === 'NativeRecorder', kind);

  const t0 = Date.now();
  const started = await page.evaluate(async () => {
    const recId = await T.recorder.start({ title: 'Staff meeting', kind: 'meeting', mode: 'session' });
    return { recId, state: T.recorder.state, rec: await T.db.getRecording(recId), active: await T.db.kvGet('native:activeRec'), calls: __native.S.calls };
  });
  const startCall = started.calls.find((c) => c[0] === 'start');
  check('start: the plugin is started with an AAC bit rate and the segment length from settings',
    startCall && startCall[1].bitrate === 16000 && startCall[1].segmentSeconds === 300, JSON.stringify(startCall));
  check('start: state is recording and the Recording is stored as a native AAC recording',
    started.state === 'recording' && started.rec?.status === 'recording' && started.rec.source === 'native' && started.rec.mime === 'audio/aac'
    && started.rec.title === 'Staff meeting' && started.rec.kind === 'meeting' && started.rec.skipSilence === false && started.rec.bitrate === 16000,
    JSON.stringify(started.rec));
  check('start: the recording id is remembered for crash recovery', started.active === started.recId, started.active);

  // Two files closed by the phone while recording.
  const s1 = segPayload(aac.a, 'seg-1.aac', t0);
  const s2 = segPayload(aac.b, 'seg-2.aac', t0 + aac.a.audioMs + 40);
  await page.evaluate(async ([a, b]) => {
    __native.emit('level', { rms: 0.2 });
    __native.emit('level', { rms: 0.001 });
    __native.close(a);
    await T.waitFor(() => T.log.some((e) => e.evt === 'segment' && e.idx === 0));
    __native.close(b);
    __native.close(b);   // the same file announced twice must be stored once
    await T.waitFor(() => T.log.some((e) => e.evt === 'segment' && e.idx === 1));
  }, [s1, s2]);

  // An interruption (a phone call) and its end.
  const gapState = await page.evaluate(async () => {
    __native.emit('interrupted', { reason: 'A phone call or another app took over the microphone.' });
    const during = { state: T.recorder.state, gaps: JSON.parse(JSON.stringify(T.recorder.current.gaps)) };
    await new Promise((r) => setTimeout(r, 60));
    __native.emit('resumed', {});
    const after = { state: T.recorder.state, gaps: JSON.parse(JSON.stringify(T.recorder.current.gaps)) };
    return { during, after };
  });
  check('interrupted: state, a gap with the reason, and the event',
    gapState.during.state === 'interrupted' && gapState.during.gaps.length === 1 && gapState.during.gaps[0].resumedAt === null
    && /phone call/.test(gapState.during.gaps[0].reason), JSON.stringify(gapState.during));
  check('resumed: state is recording again and the gap is closed',
    gapState.after.state === 'recording' && gapState.after.gaps[0].resumedAt >= gapState.after.gaps[0].at, JSON.stringify(gapState.after));

  // Pause and resume go through to the plugin.
  const paused = await page.evaluate(async () => {
    await T.recorder.pause();
    const p = T.recorder.state;
    await T.recorder.resume();
    return { p, r: T.recorder.state, calls: __native.S.calls.map((c) => c[0]) };
  });
  check('pause and resume reach the plugin and change the state', paused.p === 'paused' && paused.r === 'recording' && paused.calls.includes('pause') && paused.calls.includes('resume'), JSON.stringify(paused));

  await page.waitForTimeout(1300);   // let at least one tick fire

  // Stop. The phone closes the third file without sending an event; the recorder must find it in the list.
  const s3 = segPayload(aac.c, 'seg-3.aac', t0 + aac.a.audioMs + aac.b.audioMs + 400);
  const done = await page.evaluate(async (last) => {
    __native.S.onStop = last; __native.save();
    const rec = await T.recorder.stop();
    return {
      rec, state: T.recorder.state, current: T.recorder.current, stored: await T.db.getRecording(rec.id),
      segs: await T.segments(rec.id), active: await T.db.kvGet('native:activeRec'),
      deleted: __native.S.deleted, left: __native.S.finished.length, log: T.log,
    };
  }, s3);

  const want = [aac.a, aac.b, aac.c];
  const wantStarts = [s1.startWall, s2.startWall, s3.startWall];
  check('stop: three segments are in IndexedDB, in order', done.segs.length === 3 && done.segs.every((s, i) => s.idx === i), done.segs.map((s) => s.idx).join(','));
  check('segments: mime is audio/aac and none is marked truncated', done.segs.every((s) => s.mime === 'audio/aac' && s.truncated === false), done.segs.map((s) => s.mime).join(','));
  check('segments: the stored bytes are exactly the files from the phone',
    done.segs.every((s, i) => s.dataBytes === want[i].bytes && s.bytes === want[i].bytes && s.b64 === readFileSync(want[i].file).toString('base64')),
    done.segs.map((s) => s.dataBytes).join(',') + ' vs ' + want.map((w) => w.bytes).join(','));
  check('segments: start, end and length come from the phone, and the timeline starts at the file start',
    done.segs.every((s, i) => s.startWall === wantStarts[i] && s.audioMs === want[i].audioMs && s.endWall === wantStarts[i] + want[i].audioMs
      && s.timeline.length === 1 && s.timeline[0].t === 0 && s.timeline[0].wall === wantStarts[i]),
    JSON.stringify(done.segs.map(({ b64, ...m }) => m)));
  const dec = done.segs.map((s, i) => decodes(`live-${i}.aac`, s.b64));
  check('segments: each one is a standalone AAC file that decodes (16 kHz mono)',
    dec.every((d, i) => d.ok && d.codec === 'aac' && d.channels === 1 && d.rate === 16000 && Math.abs(d.ms - want[i].audioMs) < 5), JSON.stringify(dec));

  const sumMs = want.reduce((n, w) => n + w.audioMs, 0), sumBytes = want.reduce((n, w) => n + w.bytes, 0);
  check('stop: totals are the exact sums of the stored segments',
    done.rec.audioMs === sumMs && done.rec.bytes === sumBytes && done.rec.segmentCount === 3, `${done.rec.audioMs}/${sumMs} ms, ${done.rec.bytes}/${sumBytes} bytes, ${done.rec.segmentCount} segments`);
  check('stop: the Recording is done, with its end time and elapsed time, and is what the database holds',
    done.rec.status === 'done' && done.rec.endedAt >= done.rec.createdAt && done.rec.elapsedMs === done.rec.endedAt - done.rec.createdAt
    && done.stored.status === 'done' && done.stored.segmentCount === 3 && done.stored.gaps.length === 1,
    JSON.stringify({ status: done.rec.status, elapsedMs: done.rec.elapsedMs, gaps: done.stored.gaps.length }));
  check('stop: the recorder is idle with no current recording', done.state === 'idle' && done.current === null, done.state);
  check('deleteSegment was called for each file, and only after it was stored',
    [s1, s2, s3].every((s) => done.deleted.includes(s.uri)) && done.left === 0, JSON.stringify(done.deleted));
  check('stop: the crash-recovery marker is cleared', done.active === undefined, String(done.active));

  const ev = (name) => done.log.filter((e) => e.evt === name);
  check('events: state went recording, interrupted, recording, paused, recording, idle',
    ev('state').map((e) => e.state).join(' ') === 'recording interrupted recording paused recording idle', ev('state').map((e) => e.state).join(' '));
  check('events: segment fired once per stored file', ev('segment').map((e) => e.idx).join(',') === '0,1,2' && ev('segment').every((e) => e.recId === started.recId), ev('segment').map((e) => e.idx).join(','));
  check('events: level carries rms and a speaking flag', ev('level').length === 2 && ev('level')[0].speaking === true && ev('level')[1].speaking === false && ev('level')[0].rms === 0.2, JSON.stringify(ev('level')));
  const ticks = ev('tick');
  check('events: tick about once a second with elapsed time, audio time and bytes',
    ticks.length >= 1 && ticks.every((t) => t.elapsedMs > 0 && t.audioMs >= 0 && t.bytes >= 0), JSON.stringify(ticks.slice(0, 2)));
  check('events: interrupted and resumed were passed on, and no error was raised', ev('interrupted').length === 1 && ev('resumed').length === 1 && ev('error').length === 0, JSON.stringify(ev('error')));

  await context.close();
}

async function scenarioKilled(browser, base, aac) {
  // The app is killed while recording: one file was already collected, one was finished but not collected, and
  // one was still being written (the phone reports it as truncated with an estimated length).
  const files = { 'seg-1.aac': aac.a.file, 'seg-2.aac': aac.b.file, 'seg-3.aac': aac.c.file };
  const context = await newContext(browser, base, files);
  let page = await openPage(context, base, 'killed');
  const t0 = Date.now();
  const s1 = segPayload(aac.a, 'seg-1.aac', t0);
  const s2 = segPayload(aac.b, 'seg-2.aac', t0 + aac.a.audioMs + 30);
  const s3 = segPayload(aac.c, 'seg-3.aac', t0 + aac.a.audioMs + aac.b.audioMs + 60, { truncated: true, audioMs: aac.c.audioMs + 900, endWall: t0 + aac.a.audioMs + aac.b.audioMs + 60 + aac.c.audioMs + 900 });

  const recId = await page.evaluate(async (first) => {
    const id = await T.recorder.start({ kind: 'sermon', mode: 'allday' });
    __native.close(first);
    await T.waitFor(() => T.log.some((e) => e.evt === 'segment' && e.idx === 0));
    return id;
  }, s1);

  // Kill: the phone side is idle again and holds two files; the page starts from nothing.
  await page.evaluate(([b, c]) => { __native.S.state = 'idle'; __native.S.finished.push(b, c); __native.S.deleted = []; __native.save(); }, [s2, s3]);
  page = await openPage(context, base, 'killed');

  const out = await page.evaluate(async (id) => {
    const before = await T.db.getRecording(id);
    const recovered = await T.recorder.recoverInterrupted();
    return {
      before: before.status, recovered, state: T.recorder.state, segs: await T.segments(id),
      active: await T.db.kvGet('native:activeRec'), deleted: __native.S.deleted, left: __native.S.finished.length,
      again: await T.recorder.recoverInterrupted(),
    };
  }, recId);

  const rec = out.recovered[0];
  check('recoverInterrupted: returns the recording that was cut short', out.before === 'recording' && out.recovered.length === 1 && rec?.id === recId, `${out.before}, ${out.recovered.length}`);
  check('recoverInterrupted: the leftover files are now segments 1 and 2 of that recording',
    out.segs.length === 3 && out.segs.map((s) => s.idx).join(',') === '0,1,2' && out.segs[1].startWall === s2.startWall && out.segs[2].startWall === s3.startWall
    && out.segs.every((s) => s.mime === 'audio/aac') && out.segs[1].dataBytes === aac.b.bytes && out.segs[2].dataBytes === aac.c.bytes,
    JSON.stringify(out.segs.map(({ b64, ...m }) => m)));
  const third = out.segs[2];
  // Chromium builds without AAC decoding keep the phone's estimate; builds with it measure the real length.
  check('recoverInterrupted: the cut-off file is marked truncated and its end follows from its length',
    third?.truncated === true && out.segs[1].truncated === false && third.endWall === third.startWall + third.audioMs
    && (Math.abs(third.audioMs - aac.c.audioMs) < 120 || third.audioMs === aac.c.audioMs + 900), `audioMs ${third?.audioMs}, real ${aac.c.audioMs}`);
  check('recoverInterrupted: the recording is done with exact totals and a closing gap that says why',
    rec?.status === 'done' && rec.segmentCount === 3 && rec.bytes === aac.a.bytes + aac.b.bytes + aac.c.bytes
    && rec.audioMs === out.segs.reduce((n, s) => n + s.audioMs, 0) && rec.endedAt >= third.endWall
    && rec.gaps.length === 1 && rec.gaps[0].resumedAt === null && /closed|restarted/.test(rec.gaps[0].reason),
    JSON.stringify({ status: rec?.status, segmentCount: rec?.segmentCount, gaps: rec?.gaps }));
  check('recoverInterrupted: both leftover files were deleted from the phone and the marker is cleared',
    out.deleted.includes(s2.uri) && out.deleted.includes(s3.uri) && out.left === 0 && out.active === undefined, JSON.stringify(out.deleted));
  check('recoverInterrupted: the recorder stays idle, and a second call finds nothing', out.state === 'idle' && out.again.length === 0, `${out.state}, ${out.again.length}`);

  // Audio on the phone that no recording claims (the app's data was cleared) still gets a home.
  const orphan = segPayload(aac.a, 'seg-9.aac', Date.now() - 5000);
  files['seg-9.aac'] = aac.a.file;
  const adopted = await page.evaluate(async (seg) => {
    __native.S.finished.push(seg); __native.save();
    const recovered = await T.recorder.recoverInterrupted();
    return { recovered, segs: recovered[0] ? (await T.segments(recovered[0].id)).length : 0, left: __native.S.finished.length };
  }, orphan);
  check('recoverInterrupted: a file with no recording becomes a new "Recovered recording"',
    adopted.recovered.length === 1 && adopted.recovered[0].id !== recId && /^Recovered recording/.test(adopted.recovered[0].title)
    && adopted.recovered[0].status === 'done' && adopted.segs === 1 && adopted.left === 0, JSON.stringify(adopted.recovered.map((r) => r.title)));

  await context.close();
}

async function scenarioReload(browser, base, aac) {
  // Only the page dies (iOS discards the web view to save memory); the phone keeps recording.
  const files = { 'seg-1.aac': aac.a.file, 'seg-2.aac': aac.b.file, 'seg-3.aac': aac.c.file };
  const context = await newContext(browser, base, files);
  let page = await openPage(context, base, 'reload');
  const t0 = Date.now();
  const s1 = segPayload(aac.a, 'seg-1.aac', t0);
  const s2 = segPayload(aac.b, 'seg-2.aac', t0 + aac.a.audioMs + 30);
  const s3 = segPayload(aac.c, 'seg-3.aac', t0 + aac.a.audioMs + aac.b.audioMs + 60);

  const recId = await page.evaluate(async (first) => {
    const id = await T.recorder.start({ title: 'All day', kind: 'other', mode: 'allday' });
    __native.close(first);
    await T.waitFor(() => T.log.some((e) => e.evt === 'segment' && e.idx === 0));
    return id;
  }, s1);

  // A file is closed while no page is listening, then the page comes back.
  await page.evaluate((b) => { __native.S.finished.push(b); __native.save(); }, s2);
  page = await openPage(context, base, 'reload');

  const back = await page.evaluate(async (last) => {
    const recovered = await T.recorder.recoverInterrupted();
    const state = T.recorder.state, currentId = T.recorder.current?.id;
    await T.waitFor(() => T.log.some((e) => e.evt === 'segment' && e.idx === 1));
    let second = null;
    try { await T.recorder.start({ title: 'Second' }); } catch (err) { second = { name: err.name, message: err.message }; }
    __native.S.onStop = last; __native.save();
    const rec = await T.recorder.stop();
    return { recovered, state, currentId, second, rec, segs: (await T.segments(rec.id)).map(({ b64, ...m }) => m), all: (await T.db.listRecordings()).length };
  }, s3);
  check('page reload while the phone keeps recording: nothing is reported as crashed and the recorder is recording the same recording',
    back.recovered.length === 0 && back.state === 'recording' && back.currentId === recId, JSON.stringify({ n: back.recovered.length, state: back.state }));
  check('page reload: a second start is refused in plain words and creates nothing', back.second?.name === 'UserError' && /already running/.test(back.second.message) && back.all === 1, JSON.stringify(back.second));
  check('page reload: files closed before, during and after the reload end up as segments 0, 1, 2 of one recording',
    back.rec.status === 'done' && back.rec.segmentCount === 3 && back.segs.map((s) => s.idx).join(',') === '0,1,2'
    && back.segs[0].startWall === s1.startWall && back.segs[1].startWall === s2.startWall && back.segs[2].startWall === s3.startWall
    && back.rec.bytes === aac.a.bytes + aac.b.bytes + aac.c.bytes, JSON.stringify(back.segs.map((s) => [s.idx, s.startWall])));

  await context.close();
}

async function scenarioErrors(browser, base, aac) {
  const files = { 'seg-1.aac': aac.a.file };
  const context = await newContext(browser, base, files);
  const page = await openPage(context, base, 'errors');

  const denied = await page.evaluate(async () => {
    __native.S.failStart = { code: 'PERMISSION_DENIED', message: 'Longhand is not allowed to use the microphone. Open the Settings app, choose Longhand, and turn on Microphone.' };
    __native.save();
    let error = null;
    try { await T.recorder.start({ kind: 'meeting' }); } catch (err) { error = { name: err.name, message: err.message, code: err.code }; }
    const out = { error, state: T.recorder.state, recordings: (await T.db.listRecordings()).length, active: await T.db.kvGet('native:activeRec') };
    __native.S.failStart = { code: 'WEIRD', message: 'NSOSStatusErrorDomain -50' }; __native.save();
    try { await T.recorder.start({ kind: 'meeting' }); } catch (err) { out.other = { name: err.name, message: err.message }; }
    __native.S.failStart = null; __native.save();
    return out;
  });
  check('microphone permission refused: start throws a UserError with the plain-English reason and leaves nothing behind',
    denied.error?.name === 'UserError' && /not allowed to use the microphone/.test(denied.error.message) && denied.state === 'idle'
    && denied.recordings === 0 && denied.active === undefined, JSON.stringify(denied));
  check('an unexpected native error is replaced by a plain message, not shown raw',
    denied.other?.name === 'UserError' && !/NSOSStatus/.test(denied.other.message) && /could not start/.test(denied.other.message), JSON.stringify(denied.other));

  // A file that cannot be read stays on the phone; it is never deleted unread.
  const t0 = Date.now();
  const missing = { uri: FOLDER + 'seg-404.aac', startWall: t0, endWall: t0 + 4000, audioMs: 4000, bytes: 9000, mime: 'audio/aac', truncated: false };
  const good = segPayload(aac.a, 'seg-1.aac', t0 + 4100);
  const unread = await page.evaluate(async ([bad, ok]) => {
    const id = await T.recorder.start({ kind: 'meeting' });
    __native.close(bad);
    __native.close(ok);
    await T.waitFor(() => T.log.some((e) => e.evt === 'segment' && e.idx === 0));
    const rec = await T.recorder.stop();
    return { rec, segs: (await T.segments(id)).length, deleted: __native.S.deleted, left: __native.S.finished.map((s) => s.uri), active: await T.db.kvGet('native:activeRec'), id };
  }, [missing, good]);
  check('a file that cannot be read is left on the phone, the rest of the recording is saved, and recovery stays armed',
    unread.rec.status === 'done' && unread.segs === 1 && !unread.deleted.includes(missing.uri) && unread.left.includes(missing.uri)
    && unread.deleted.includes(good.uri) && unread.active === unread.id, JSON.stringify({ deleted: unread.deleted, left: unread.left, active: unread.active }));

  await context.close();
}

// ---------------------------------------------------------------- exports from inside the phone apps

/**
 * Inside the apps there is no download manager and no navigator.share, so saveBlob() has to write the file
 * with the Filesystem plugin and offer it with Share. The plugins here are stand-ins that keep every call,
 * and reassemble the chunks so the bytes that reached "disk" can be compared with the bytes that went in.
 */
function fakeExportBridge() {
  const calls = [];
  let chunks = [];
  globalThis.__exportCalls = calls;
  const Filesystem = {
    rmdir: async (o) => { calls.push(['rmdir', o.path]); },
    mkdir: async (o) => { calls.push(['mkdir', o.path]); },
    writeFile: async (o) => { calls.push(['writeFile', o.path, o.directory]); chunks = [o.data]; },
    appendFile: async (o) => { calls.push(['appendFile', o.path, o.directory]); chunks.push(o.data); },
    getUri: async (o) => { calls.push(['getUri', o.path]); return { uri: 'file:///CACHE/' + o.path }; },
  };
  const Share = {
    share: async (o) => {
      calls.push(['share', JSON.stringify(o.files)]);
      const mode = globalThis.__shareMode;
      if (mode === 'cancel') throw Object.assign(new Error('Share canceled'), { code: 'UNIMPLEMENTED' });
      if (mode === 'fail') throw new Error('no activity found to handle the intent');
      return {};
    },
  };
  globalThis.__joinChunks = () => chunks.join('');
  globalThis.Capacitor = { isNativePlatform: () => true, Plugins: { Filesystem, Share } };
}

async function scenarioExport(browser, base) {
  const context = await browser.newContext();
  await context.addInitScript(fakeExportBridge);
  await context.route('**/__native_test.html', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>native test</title>' }));
  const page = await context.newPage();
  page.on('pageerror', (err) => console.log(`# [export] page error: ${err.message}`));
  await page.goto(`${base}/__native_test.html`);

  const out = await page.evaluate(async () => {
    const { saveBlob } = await import('/js/export/save.js');
    // Four megabytes, so the writer has to append as well as write. The pattern makes a silent truncation or
    // a chunk written out of order impossible to miss.
    const size = 4 * 1024 * 1024;
    const bytes = new Uint8Array(size);
    for (let i = 0; i < size; i++) bytes[i] = (i * 31 + (i >> 11)) & 0xff;
    const sum = (u8) => { let a = 0; for (let i = 0; i < u8.length; i++) a = (a * 33 + u8[i]) >>> 0; return a; };
    const blob = new Blob([bytes], { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });

    const result = await saveBlob(blob, 'Sermon.docx');
    const written = Uint8Array.from(atob(globalThis.__joinChunks()), (c) => c.charCodeAt(0));

    globalThis.__shareMode = 'cancel';
    const cancelled = await saveBlob(new Blob(['x']), 'Small.txt');

    globalThis.__shareMode = 'fail';
    let threw = '';
    try { await saveBlob(new Blob(['x']), 'Small.txt'); } catch (err) { threw = err.message; }

    return {
      result, cancelled, threw,
      calls: globalThis.__exportCalls,
      inSize: size, outSize: written.length, inSum: sum(bytes), outSum: sum(written),
      anchorLinks: document.querySelectorAll('a[download]').length,
    };
  });

  const first = out.calls.filter((c) => c[0] === 'writeFile');
  const appends = out.calls.filter((c) => c[0] === 'appendFile');
  check('export: inside the app the file is written by the Filesystem plugin, not a download link',
    first.length === 3 && out.anchorLinks === 0, `${first.length} writeFile, ${out.anchorLinks} download links`);
  check('export: a large file is written in chunks rather than as one huge base64 string',
    appends.length >= 1 && first[0][1] === 'exports/Sermon.docx' && first[0][2] === 'CACHE',
    `${appends.length} appends, path ${first[0] && first[0][1]}`);
  check('export: every byte arrives on disk, in order', out.outSize === out.inSize && out.outSum === out.inSum,
    `in ${out.inSize}/${out.inSum}, out ${out.outSize}/${out.outSum}`);
  check('export: the stale folder from the last export is cleared first',
    out.calls[0][0] === 'rmdir' && out.calls[0][1] === 'exports', JSON.stringify(out.calls[0]));
  check('export: the written file is handed to the share sheet and reported as shared',
    out.result === 'shared' && out.calls.some((c) => c[0] === 'share' && c[1].includes('file:///CACHE/exports/Sermon.docx')),
    `${out.result}, ${JSON.stringify(out.calls.filter((c) => c[0] === 'share')[0])}`);
  check('export: closing the share sheet is a normal choice, not an error', out.cancelled === 'cancelled', out.cancelled);
  check('export: a share that genuinely fails is reported', /no activity found/.test(out.threw), out.threw);

  await context.close();
}

/**
 * The two native recorders decide when to stop and start writing from the loudness of each buffer, using the
 * same arithmetic as the browser's worklet. Get it wrong and words go missing, which is the worst thing this
 * app can do. The native code cannot run here, so the arithmetic is repeated below, exactly, and run over the
 * real gaps fixture: a talk, a long silence, then another talk. Both buffer sizes the phones actually use are
 * tried, because iOS hands over about 85 ms at a time and Android 20 ms.
 */
function silenceCheck() {
  const out = join(SCRATCH, 'gaps.f32');
  const made = run('ffmpeg', ['-hide_banner', '-v', 'error', '-y', '-i', GAPS, '-ac', '1', '-ar', '16000', '-f', 'f32le', out]);
  if (made.status !== 0) { check('silence: fixture decoded', false, made.stderr); return; }
  const raw = readFileSync(out);
  const pcm = new Float32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
  const totalMs = pcm.length / 16000 * 1000;

  // MIN_THRESHOLD, NOISE_RATIO, NOISE_CAP, HANGOVER_MS and SILENCE_MS in PcmAacRecorder.kt and
  // AudioSegmentRecorder.swift, and the same five numbers in the browser's recorder.
  const written = (chunkMs) => {
    const MIN = 0.008, RATIO = 3, CAP = 0.02, HANG = 300, SIL = 3000;
    const n = Math.round(16000 * chunkMs / 1000);
    let floor = MIN, hangUntil = 0, quietSince = 0, writing = false;
    const spans = [];
    for (let i = 0; i + n <= pcm.length; i += n) {
      const at = i / 16000 * 1000 + chunkMs;
      let sum = 0;
      for (let k = i; k < i + n; k++) sum += pcm[k] * pcm[k];
      const rms = Math.sqrt(sum / n);
      floor = rms < floor ? rms : Math.min(CAP, floor * 0.99 + rms * 0.01);
      if (rms >= Math.max(floor * RATIO, MIN)) { hangUntil = at + HANG; quietSince = 0; }
      else if (at >= hangUntil && quietSince === 0) { quietSince = at; }
      const speaking = quietSince === 0 || at - quietSince < SIL;
      if (speaking && !writing) { writing = true; spans.push({ from: at, to: totalMs }); }
      else if (!speaking && writing) { writing = false; spans[spans.length - 1].to = at; }
    }
    return spans;
  };

  const fine = written(20);       // Android
  const coarse = written(85.333); // iOS
  check('silence: the one long gap in the fixture is found, and only that one',
    fine.length === 2 && coarse.length === 2, `${fine.length} and ${coarse.length} stretches written`);
  if (fine.length !== 2 || coarse.length !== 2) return;

  const gap = (spans) => (spans[1].from - spans[0].to) / 1000;
  // The fixture's silence is 19.25 s. Three of those seconds are spent confirming it really is silence, so a
  // correct recorder skips about 16 and keeps the rest. Skipping much more would mean eating into speech.
  check('silence: about 16 of the fixture\'s 19.25 quiet seconds are skipped, never more',
    gap(fine) > 14 && gap(fine) < 17.5 && gap(coarse) > 14 && gap(coarse) < 17.5,
    `skipped ${gap(fine).toFixed(2)} s at 20 ms and ${gap(coarse).toFixed(2)} s at 85 ms`);
  check('silence: writing starts at the very beginning and runs to the very end, so no speech is cut',
    fine[0].from < 200 && coarse[0].from < 200 && fine[1].to >= totalMs - 200 && coarse[1].to >= totalMs - 200,
    `starts ${fine[0].from.toFixed(0)} ms and ${coarse[0].from.toFixed(0)} ms, ends ${fine[1].to.toFixed(0)} ms of ${totalMs.toFixed(0)} ms`);
  check('silence: the two phones agree on where the gap is, within a fifth of a second',
    Math.abs(fine[0].to - coarse[0].to) < 200 && Math.abs(fine[1].from - coarse[1].from) < 200,
    `ends ${fine[0].to.toFixed(0)} vs ${coarse[0].to.toFixed(0)} ms, resumes ${fine[1].from.toFixed(0)} vs ${coarse[1].from.toFixed(0)} ms`);
  check('silence: the recorder starts writing again before speech returns, never after it',
    fine[1].from < 64000 && coarse[1].from < 64000,
    `resumes at ${(fine[1].from / 1000).toFixed(2)} s; speech returns at about 65 s`);
}

// ---------------------------------------------------------------- the ADTS header both apps write by hand

/**
 * Both native recorders encode AAC packets themselves and put the seven byte ADTS header in front of each one.
 * That header is pure arithmetic, it was written without a phone to try it on, and a single misplaced bit
 * makes every recording unplayable. Here the same arithmetic is done in JavaScript and checked against the
 * headers ffmpeg writes into a real 16 kHz mono AAC file, frame by frame.
 */
function adtsCheck() {
  const file = join(SCRATCH, 'adts-reference.aac');
  const made = run('ffmpeg', ['-hide_banner', '-v', 'error', '-y', '-i', WAV, '-ac', '1', '-ar', '16000',
    '-c:a', 'aac', '-b:a', '16k', '-f', 'adts', file]);
  if (made.status !== 0) { check('ADTS: reference file made', false, made.stderr); return; }
  const data = readFileSync(file);

  // The same six bytes as fillAdts() in PcmAacRecorder.kt and adtsHeader() in PcmAacEncoder.swift.
  const header = (length) => {
    const profile = 2, samplingIndex = 8, channels = 1;
    return Buffer.from([
      0xFF,
      0xF1,
      ((profile - 1) << 6) + (samplingIndex << 2) + (channels >> 2),
      ((((channels & 3) << 6) + (length >> 11)) & 0xFF),
      (length & 0x7FF) >> 3,
      ((((length & 7) << 5) + 0x1F) & 0xFF),
      0xFC,
    ]);
  };

  let at = 0, frames = 0, wrong = 0, firstWrong = '';
  while (at + 7 <= data.length && frames < 200) {
    const real = data.subarray(at, at + 7);
    if (real[0] !== 0xFF || (real[1] & 0xF0) !== 0xF0) break;
    const length = ((real[3] & 3) << 11) | (real[4] << 3) | ((real[5] >> 5) & 7);
    if (length < 8) break;
    const mine = header(length);
    if (!mine.equals(real)) {
      wrong++;
      if (!firstWrong) firstWrong = `frame ${frames}: ffmpeg ${real.toString('hex')}, ours ${mine.toString('hex')}`;
    }
    frames++;
    at += length;
  }
  check('ADTS: the header the phone apps write matches the one ffmpeg writes, on every frame of a real file',
    frames > 50 && wrong === 0, firstWrong || `${frames} frames compared`);

  // And the two native files really do contain that arithmetic, so this check cannot drift away from them.
  const source = (rel) => (existsSync(join(root, rel)) ? readFileSync(join(root, rel), 'utf8') : '');
  const kt = source('plugins/recorder-bridge/android/src/main/java/app/longhand/recorderbridge/PcmAacRecorder.kt');
  const sw = source('plugins/recorder-bridge/ios/Sources/RecorderBridgePlugin/PcmAacEncoder.swift');
  // Kotlin spells the shifts "shl" and "shr", Swift spells them "<<" and ">>", so each is checked in its own words.
  const ktPieces = ['(profile - 1) shl 6', 'samplingIndex shl 2', 'channels shr 2', 'length shr 11', '(length and 0x7FF) shr 3', '(length and 7) shl 5'];
  const swPieces = ['(profile - 1) << 6', 'samplingIndex << 2', 'channels >> 2', 'length >> 11', '(length & 0x7FF) >> 3', '(length & 7) << 5'];
  const lacking = ktPieces.filter((piece) => !kt.includes(piece)).concat(swPieces.filter((piece) => !sw.includes(piece)));
  check('ADTS: both native files build the header the same way this check does', lacking.length === 0, lacking.join(', '));
}

// ---------------------------------------------------------------- structural checks of the native project

function structural() {
  const read = (rel) => (existsSync(join(root, rel)) ? readFileSync(join(root, rel), 'utf8') : '');
  /** Brackets balance once strings and comments are removed. This is all we can say about Swift and Kotlin on Linux. */
  const balanced = (src) => {
    const s = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '').replace(/"(\\.|[^"\\\n])*"/g, '""').replace(/'(\\.|[^'\\\n])'/g, "''");
    const stack = []; const pair = { ')': '(', ']': '[', '}': '{' };
    for (const c of s) { if ('([{'.includes(c)) stack.push(c); else if (pair[c]) { if (stack.pop() !== pair[c]) return false; } }
    return stack.length === 0;
  };
  const has = (src, words) => words.filter((w) => !src.includes(w));

  let config = null;
  try { config = JSON.parse(read('capacitor.config.json')); } catch {}
  check('capacitor.config.json parses: app id, name and web folder', config?.appId === 'app.longhand.recorder' && config.appName === 'Longhand' && config.webDir === 'www', JSON.stringify(config));

  const plist = read('ios/App/App/Info.plist');
  const xml = run('xmllint', ['--noout', join(root, 'ios/App/App/Info.plist')]);
  check('Info.plist is well-formed and has the microphone text, background audio and the encryption answer',
    (xml.status === 0 || xml.error) && /<key>NSMicrophoneUsageDescription<\/key>\s*<string>Longhand records the meetings and sermons you start, including while the screen is locked\.<\/string>/.test(plist)
    && /<key>UIBackgroundModes<\/key>\s*<array>\s*<string>audio<\/string>\s*<\/array>/.test(plist)
    && /<key>ITSAppUsesNonExemptEncryption<\/key>\s*<false\/>/.test(plist), xml.stderr);

  check('the Xcode project exists and uses Swift Package Manager', existsSync(join(root, 'ios/App/App.xcodeproj/project.pbxproj')) && existsSync(join(root, 'ios/App/CapApp-SPM/Package.swift')));
  const spm = read('ios/App/CapApp-SPM/Package.swift');
  check('the generated Package.swift lists the RecorderBridge plugin', /\.package\(name: "RecorderBridge", path: "[^"]*plugins\/recorder-bridge"\)/.test(spm) && spm.includes('.product(name: "RecorderBridge", package: "RecorderBridge")'), spm.split('\n').filter((l) => l.includes('Recorder')).join(' | '));
  const settings = read('android/capacitor.settings.gradle');
  check('the generated Android settings include the plugin project', settings.includes("include ':recorder-bridge'") && /recorder-bridge\/android/.test(settings) && read('android/app/capacitor.build.gradle').includes("implementation project(':recorder-bridge')"), settings.split('\n').filter((l) => l.includes('recorder-bridge')).join(' | '));

  const pkg = JSON.parse(read('plugins/recorder-bridge/package.json') || '{}');
  const rootPkg = JSON.parse(read('package.json') || '{}');
  check('plugin package: capacitor block for both platforms, installed as a local dependency, Capacitor pinned to 8.7.2',
    pkg.capacitor?.ios?.src === 'ios' && pkg.capacitor?.android?.src === 'android' && rootPkg.dependencies?.['recorder-bridge'] === 'file:plugins/recorder-bridge'
    && ['core', 'cli', 'ios', 'android'].every((n) => rootPkg.dependencies?.[`@capacitor/${n}`] === '8.7.2'), JSON.stringify(rootPkg.dependencies));
  const pluginSpm = read('plugins/recorder-bridge/Package.swift');
  check('plugin Package.swift: tools 5.9, iOS 15, capacitor-swift-pm from 8.0.0, product RecorderBridge',
    has(pluginSpm, ['swift-tools-version: 5.9', '.iOS(.v15)', 'capacitor-swift-pm.git", from: "8.0.0"', 'name: "RecorderBridge"', 'ios/Sources/RecorderBridgePlugin']).length === 0, has(pluginSpm, ['swift-tools-version: 5.9']).join());
  const entry = read('plugins/recorder-bridge/dist/plugin.js');
  check('plugin JS entry registers RecorderBridge with a browser fallback that says so', entry.includes("registerPlugin('RecorderBridge'") && /not available in the browser/.test(entry));

  const swiftDir = 'plugins/recorder-bridge/ios/Sources/RecorderBridgePlugin/';
  const swiftPlugin = read(swiftDir + 'RecorderBridgePlugin.swift');
  const swiftEngine = read(swiftDir + 'AudioSegmentRecorder.swift');
  const swiftIndex = read(swiftDir + 'SegmentIndex.swift');
  const methods = ['start', 'pause', 'resume', 'stop', 'getStatus', 'listSegments', 'deleteSegment'];
  let missing = has(swiftPlugin, ['@objc(RecorderBridgePlugin)', 'CAPPlugin, CAPBridgedPlugin', 'jsName = "RecorderBridge"', ...methods.map((m) => `CAPPluginMethod(name: "${m}"`), ...methods.map((m) => `@objc func ${m}(_ call: CAPPluginCall)`),
    '"segmentClosed"', '"interrupted"', '"resumed"', '"level"']);
  check('Swift plugin (structure only, NOT compiled): bridged plugin with all seven methods and four events', swiftPlugin.length > 2000 && missing.length === 0 && balanced(swiftPlugin), 'missing: ' + missing.join(', '));
  missing = has(swiftEngine, ['AVAudioEngine', 'installTap', 'removeTap', 'AVAudioConverter', 'PcmAacEncoder(bitrate:', 'skipSilence', 'preroll', 'silenceMs', '.aac', '.applicationSupportDirectory', '"Recordings"',
    '.playAndRecord', '.mixWithOthers', '.defaultToSpeaker', 'makeTimerSource', 'AVAudioSession.interruptionNotification', '.shouldResume',
    'AVAudioSession.routeChangeNotification', 'AVAudioSession.mediaServicesWereResetNotification', 'DispatchQueue(label:']);
  check('Swift recorder (structure only, NOT compiled): engine tap into the encoder, silence skipped with a pre-roll, session and interruption handling', swiftEngine.length > 8000 && missing.length === 0 && balanced(swiftEngine), 'missing: ' + missing.join(', '));
  const swiftEncoder = read('plugins/recorder-bridge/ios/Sources/RecorderBridgePlugin/PcmAacEncoder.swift');
  missing = has(swiftEncoder, ['kAudioFormatMPEG4AAC', 'AVSampleRateKey', 'AVNumberOfChannelsKey: 1', 'AVEncoderBitRateKey', 'AVAudioCompressedBuffer', 'packetDescriptions', 'adtsHeader', 'func reset()']);
  check('Swift encoder (structure only, NOT compiled): PCM converted to AAC and wrapped in ADTS frames by hand',
    swiftEncoder.length > 2000 && missing.length === 0 && balanced(swiftEncoder), 'missing: ' + missing.join(', '));
  check('Swift segment index (structure only, NOT compiled): JSON index that survives a restart', swiftIndex.length > 2000 && has(swiftIndex, ['index.json', 'JSONEncoder', 'JSONDecoder', '.atomic', 'recoverLeftovers']).length === 0 && balanced(swiftIndex));
  // The Capacitor CLI registers the FIRST @objc(...) it finds in each Swift file as a plugin class.
  check('only the plugin class carries an @objc(Name) marker (the Capacitor CLI registers every one it finds)',
    !/@objc\(/.test(swiftEngine) && !/@objc\(/.test(swiftIndex) && (swiftPlugin.match(/@objc\(/g) || []).length === 1);

  const ktDir = 'plugins/recorder-bridge/android/src/main/java/app/longhand/recorderbridge/';
  const ktPlugin = read(ktDir + 'RecorderBridgePlugin.kt');
  const ktService = read(ktDir + 'RecordingService.kt');
  const ktStore = read(ktDir + 'SegmentStore.kt');
  missing = has(ktPlugin, ['@CapacitorPlugin', 'name = "RecorderBridge"', 'Manifest.permission.RECORD_AUDIO', 'Manifest.permission.POST_NOTIFICATIONS', 'requestPermissionForAliases', '@PermissionCallback',
    'startForegroundService', ...methods.map((m) => `fun ${m}(call: PluginCall)`), '"segmentClosed"', '"interrupted"', '"resumed"', '"level"']);
  check('Kotlin plugin (structure only, NOT compiled): permissions through Capacitor, all seven methods and the events', ktPlugin.length > 3000 && missing.length === 0 && balanced(ktPlugin), 'missing: ' + missing.join(', '));
  missing = has(ktService, [': Service()', 'PcmAacRecorder(bitrate, segmentMs, skipSilence, sink)', 'EXTRA_SKIP_SILENCE', 'openNextFile', 'closeFile', 'encodedMs = audioMs',
    'FOREGROUND_SERVICE_TYPE_MICROPHONE', 'startForeground', 'PARTIAL_WAKE_LOCK', 'setOngoing(true)', 'addAction(0, "Stop"', 'NotificationChannel']);
  check('Kotlin service (structure only, NOT compiled): microphone foreground service driving the capture thread, notification with Stop, wake lock', ktService.length > 8000 && missing.length === 0 && balanced(ktService), 'missing: ' + missing.join(', '));
  const ktCapture = read(ktDir + 'PcmAacRecorder.kt');
  missing = has(ktCapture, ['AudioRecord(', 'MediaRecorder.AudioSource.MIC', 'MediaCodec.createEncoderByType', 'MIMETYPE_AUDIO_AAC', 'AACObjectLC', 'SAMPLE_RATE = 16000',
    'BUFFER_FLAG_CODEC_CONFIG', 'fillAdts', 'preroll', 'SILENCE_MS', 'skipSilence']);
  check('Kotlin capture (structure only, NOT compiled): AudioRecord into MediaCodec, ADTS frames written by hand, silence skipped with a pre-roll',
    ktCapture.length > 6000 && missing.length === 0 && balanced(ktCapture), 'missing: ' + missing.join(', '));
  check('Kotlin segment store (structure only, NOT compiled): JSON index in filesDir/recordings', ktStore.length > 2000 && has(ktStore, ['index.json', 'filesDir', '"recordings"', 'recoverLeftovers']).length === 0 && balanced(ktStore));

  // The phones can skip silence now, so the setting has to be reachable there. Keeping the screen on is still
  // a browser-only idea, because the native apps record with the screen off by design.
  const settingsView = read('www/js/ui/settings-view.js');
  check('settings: phones can choose when silences are skipped, and are not offered the screen-on toggle',
    /\n    field\('Skip long silences'/.test(settingsView) && settingsView.includes("native ? null : toggle('Keep the screen on"),
    'settings-view.js still gates the silence setting on native, or no longer gates the screen-on toggle');

  // "npx cap add" fills both projects with Capacitor's own logo as a placeholder. Shipping that is an easy
  // mistake to make and an embarrassing one to ship, and "npx cap sync" can put it back, so it is checked.
  // The two hashes are Capacitor 8.7.2's placeholder files, taken from its own templates.
  const iconsToCheck = [
    ['android/app/src/main/res/mipmap-xxhdpi/ic_launcher.png', 'a3285eeaedda8201f04e7737b9df8421'],
    ['ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png', '0ac741c9e1701ee14dd05ea131f7cfd8'],
  ];
  const placeholders = iconsToCheck.filter(([rel, md5]) =>
    existsSync(join(root, rel)) && createHash('md5').update(readFileSync(join(root, rel))).digest('hex') === md5);
  check('icons: the phone apps carry Longhand\'s own mark, not the Capacitor placeholder',
    placeholders.length === 0, placeholders.map(([rel]) => rel).join(', ') + ' (run: npm run icons)');
  const background = read('android/app/src/main/res/values/ic_launcher_background.xml');
  check('icons: the Android icon sits on the mark\'s own cream, not on white',
    background.toLowerCase().includes('#f6f3ee'), background.trim());

  const manifest = read('plugins/recorder-bridge/android/src/main/AndroidManifest.xml');
  missing = has(manifest, ['android.permission.RECORD_AUDIO', 'android.permission.FOREGROUND_SERVICE"', 'android.permission.FOREGROUND_SERVICE_MICROPHONE', 'android.permission.POST_NOTIFICATIONS', 'android.permission.WAKE_LOCK',
    'app.longhand.recorderbridge.RecordingService', 'android:foregroundServiceType="microphone"', 'android:exported="false"']);
  check('Android manifest: permissions and the microphone service', missing.length === 0 && run('xmllint', ['--noout', join(root, 'plugins/recorder-bridge/android/src/main/AndroidManifest.xml')]).status !== 1, 'missing: ' + missing.join(', '));
  const gradle = read('plugins/recorder-bridge/android/build.gradle');
  check('Android plugin build file: library with Kotlin, same namespace as the sources', has(gradle, ["apply plugin: 'com.android.library'", 'kotlin', 'namespace = "app.longhand.recorderbridge"', "project(':capacitor-android')"]).length === 0);

  const iosYml = read('.github/workflows/ios.yml'), androidYml = read('.github/workflows/android.yml');
  check('CI: iOS compile check on macos-26 for every push, TestFlight by hand', has(iosYml, ['macos-26', 'push:', 'workflow_dispatch:', 'CODE_SIGNING_ALLOWED=NO', 'iphonesimulator', 'fastlane ios beta', 'npx cap sync ios']).length === 0);
  check('CI: Android debug APK artifact for every push, signed release by hand', has(androidYml, ['push:', 'workflow_dispatch:', 'assembleDebug', 'upload-artifact', 'app-debug.apk', 'assembleRelease', 'ANDROID_KEYSTORE_BASE64', 'npx cap sync android']).length === 0);
  check('fastlane: Fastfile, Appfile, Matchfile and Gemfile are present', ['fastlane/Fastfile', 'fastlane/Appfile', 'fastlane/Matchfile', 'Gemfile'].every((f) => read(f).length > 50)
    && has(read('fastlane/Fastfile'), ['lane :beta', 'match(', 'build_app(', 'upload_to_testflight(']).length === 0);
  const ignore = read('.gitignore');
  check('.gitignore keeps copied web assets, node_modules and build outputs out of git', has(ignore, ['node_modules/', 'ios/App/App/public', 'android/app/src/main/assets/public', 'android/app/build', 'ios/DerivedData']).length === 0);
  const doc = read('docs/native.md');
  check('docs/native.md covers cost, steps, TestFlight and what has not been verified', doc.length > 4000 && has(doc, ['99', '25', 'TestFlight', 'public link', 'never run on a phone']).length === 0, has(doc, ['99', '25', 'TestFlight', 'public link', 'never run on a phone']).join(', '));
  const webRec = read('www/js/recorder/native-recorder.js');
  check('native-recorder.js has no bare imports (nothing from @capacitor), so the web build stays bundler-free',
    !/from\s+['"]@/.test(webRec) && !/import\(\s*['"]@/.test(webRec) && [...webRec.matchAll(/from\s+'([^']+)'/g)].every((m) => m[1].startsWith('../core/')));
  const save = read('www/js/export/save.js');
  check('save.js has no bare imports either, and reaches the phone plugins through globalThis.Capacitor',
    !/from\s+['"]@/.test(save) && !/import\(\s*['"]@/.test(save) && /globalThis\.Capacitor\?\.Plugins/.test(save));
  const deps = JSON.parse(read('package.json'));
  check('the Filesystem and Share plugins are pinned on Capacitor 8, like every other dependency',
    /^8\./.test(deps.dependencies['@capacitor/filesystem'] || '') && /^8\./.test(deps.dependencies['@capacitor/share'] || ''),
    `${deps.dependencies['@capacitor/filesystem']}, ${deps.dependencies['@capacitor/share']}`);
  const capSettings = read('android/capacitor.settings.gradle');
  check('both native projects are wired up for them (npx cap sync was run and its output committed)',
    spm.includes('CapacitorFilesystem') && spm.includes('CapacitorShare')
    && capSettings.includes('capacitor-filesystem') && capSettings.includes('capacitor-share'));
}

// ---------------------------------------------------------------- main

const aac = { a: makeAac('src-a.aac', 0, 5), b: makeAac('src-b.aac', 5, 5), c: makeAac('src-c.aac', 10, 4) };
check('fixture: ffmpeg made three AAC (ADTS) files from meeting.wav', [aac.a, aac.b, aac.c].every((f) => f.bytes > 2000 && f.audioMs > 3000 && readFileSync(f.file)[0] === 0xff),
  [aac.a, aac.b, aac.c].map((f) => `${f.bytes} bytes / ${f.audioMs} ms`).join(', '));

const { server, port } = await startServer(0);
const base = `http://127.0.0.1:${port}`;
const browser = await chromium.launch();
try {
  for (const [name, fn] of [['live', scenarioLive], ['killed', scenarioKilled], ['reload', scenarioReload], ['errors', scenarioErrors], ['export', scenarioExport]]) {
    try { await fn(browser, base, aac); } catch (err) { check(`scenario "${name}" ran to the end`, false, err.stack || err.message); }
  }
} finally {
  await browser.close();
  server.close();
}
silenceCheck();
adtsCheck();
structural();

console.log(failed ? `\n${failed} check(s) FAILED` : '\nall native checks passed (web side of the bridge; Swift and Kotlin were checked for structure only, not compiled)');
process.exit(failed ? 1 : 0);
