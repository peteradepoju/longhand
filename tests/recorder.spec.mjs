// Recorder module checks. Run: node tests/recorder.spec.mjs   (about two minutes: it records in real time)
// Prints one line per check and exits non-zero when any check fails. ONLY=1,3 runs just those scenarios.
//
// Real in this spec: Chromium's MediaRecorder, AudioWorklet, Web Locks and IndexedDB, fed by the fake
// microphone playing tests/fixtures/gaps.wav. Stored segments are written to a scratch folder and checked
// with ffprobe and ffmpeg. Nothing is mocked. Interruptions are provoked from the page, since headless
// Chromium has no real device to unplug or put to sleep: the AudioContext is suspended, the microphone track
// is ended, and a sleeping device is imitated by blocking the page for a few seconds.
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../scripts/serve.mjs';

// Playwright is installed globally on the build machine; require finds it there and in a local install.
const { chromium } = createRequire(import.meta.url)('playwright');

const here = dirname(fileURLToPath(import.meta.url));
const GAPS = join(here, 'fixtures', 'gaps.wav');   // speech 0-39 s, silence 39-62 s, speech 62-104 s
const SCRATCH = process.env.LONGHAND_SCRATCH || mkdtempSync(join(tmpdir(), 'longhand-recorder-'));
mkdirSync(SCRATCH, { recursive: true });
const only = (process.env.ONLY || '').split(',').map((s) => s.trim()).filter(Boolean);

let failed = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`ok - ${name}${detail ? ' (' + detail + ')' : ''}`);
  else { failed++; console.log(`FAIL - ${name}${detail ? ' :: ' + String(detail).slice(0, 600) : ''}`); }
}
const run = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
const sec = (ms) => (ms / 1000).toFixed(2) + ' s';

/** Write one stored segment to disk and inspect it on its own, as a standalone file. */
function probe(name, b64) {
  const file = join(SCRATCH, name);
  writeFileSync(file, Buffer.from(b64, 'base64'));
  const p = run('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name,channels:packet=pts_time,duration_time', '-of', 'json', file]);
  let info = {};
  try { info = JSON.parse(p.stdout || '{}'); } catch {}
  const packets = info.packets || [];
  const last = packets[packets.length - 1];
  const durationMs = last ? (Number(last.pts_time) + (Number(last.duration_time) || 0.02)) * 1000 : 0;
  const d = run('ffmpeg', ['-hide_banner', '-v', 'error', '-i', file, '-f', 'null', '-']);
  return {
    file, durationMs, packets: packets.length,
    codec: info.streams?.[0]?.codec_name || '', channels: info.streams?.[0]?.channels || 0,
    ok: p.status === 0 && d.status === 0 && packets.length > 0, errors: (p.stderr + d.stderr).trim(),
  };
}

async function launch(wav) {
  return chromium.launch({
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${wav}`],
  });
}

/** A blank page on the app's origin with the recorder loaded and every event logged into window.T.log. */
async function openPage(context, base, label) {
  const page = await context.newPage();
  page.on('pageerror', (err) => console.log(`# [${label}] page error: ${err.message}`));
  page.on('console', (msg) => { if (msg.type() === 'error' || msg.type() === 'warning') console.log(`# [${label}] console ${msg.type()}: ${msg.text()}`); });
  await page.route('**/__recorder_test.html', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>recorder test</title>' }));
  await page.goto(`${base}/__recorder_test.html`);
  await page.evaluate(async () => {
    const settings = await import('/js/core/settings.js');
    await settings.loadSettings();
    const { getRecorder } = await import('/js/recorder/index.js');
    const db = await import('/js/core/db.js');
    const { bus } = await import('/js/core/events.js');
    const r = getRecorder();
    const log = { states: [], ticks: [], levels: [], segments: [], interrupted: [], resumed: 0, errors: [], bus: [] };
    r.on('state', (e) => log.states.push(e.state));
    r.on('tick', (e) => log.ticks.push(e));
    r.on('level', (e) => log.levels.push({ at: Date.now(), rms: e.rms, speaking: e.speaking }));
    r.on('segment', (e) => log.segments.push(e.idx));
    r.on('interrupted', (e) => log.interrupted.push(e.reason));
    r.on('resumed', () => { log.resumed++; });
    r.on('error', (e) => log.errors.push(e.error?.message || String(e.error)));
    bus.on('recordings-changed', (e) => log.bus.push({ id: e?.id, state: r.state }));
    const b64 = (buf) => {
      const bytes = new Uint8Array(buf);
      let s = '';
      for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      return btoa(s);
    };
    window.T = {
      r, db, log,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      /** Everything stored for a recording: the record, segment metadata with audio as base64, loose chunks. */
      async dump(id) {
        const rec = await db.getRecording(id);
        const metas = await db.listSegmentMeta(id);
        const segs = [];
        for (const m of metas) segs.push({ ...m, b64: b64((await db.getSegment(id, m.idx)).data) });
        return { rec, segs, looseChunks: await db.listChunkSegments(id) };
      },
    };
  });
  return page;
}

/** Checks shared by every scenario: each segment stands on its own and its clock matches the file. */
function checkSegments(tag, segs, { truncated = false, extraMs = {} } = {}) {
  check(`${tag}: segment numbers run 0..n-1 without gaps`, segs.every((s, i) => s.idx === i), segs.map((s) => s.idx).join(','));
  for (const s of segs) {
    const p = probe(`${tag}-seg${s.idx}.webm`, s.b64);
    s.probe = p;
    check(`${tag}: segment ${s.idx} decodes on its own as mono Opus`, p.ok && p.codec === 'opus' && p.channels === 1, p.ok ? `${p.codec}, ${p.packets} packets` : p.errors);
    const extra = extraMs[s.idx] || 0;   // only the simulated freeze has one, see scenario 5
    check(`${tag}: segment ${s.idx} file length matches audioMs`, Math.abs(p.durationMs - extra - s.audioMs) < 900 && p.durationMs > 500, `file ${sec(p.durationMs)}, audioMs ${sec(s.audioMs)}${extra ? `, expected difference ${sec(extra)}` : ''}`);
    const tl = s.timeline || [];
    check(`${tag}: segment ${s.idx} timeline starts at {t:0, wall:startWall} and only moves forward`,
      tl.length >= 1 && tl[0].t === 0 && tl[0].wall === s.startWall && tl.every((e, i) => i === 0 || (e.t > tl[i - 1].t && e.wall > tl[i - 1].wall)) && s.endWall >= tl[tl.length - 1].wall,
      JSON.stringify(tl));
    check(`${tag}: segment ${s.idx} is ${truncated ? '' : 'not '}marked truncated and has its bytes`, s.truncated === truncated && s.bytes > 0 && s.bytes === Buffer.from(s.b64, 'base64').length);
  }
}

// ---------------------------------------------------------------- 1. rotation into standalone segments

async function scenarioRotation(base) {
  const browser = await launch(GAPS);
  try {
    const page = await openPage(await browser.newContext(), base, 'rotation');
    const out = await page.evaluate(async () => {
      const { r, log, sleep, dump } = window.T;
      const id = await r.start({ title: 'Rotation test', kind: 'meeting', mode: 'session', _test: { segmentSeconds: 8, rotateGraceSeconds: 3 } });
      let secondStart = '';
      try { await r.start({ title: 'second' }); } catch (err) { secondStart = `${err.name}: ${err.message}`; }
      const liveStatus = (await window.T.db.getRecording(id)).status;
      await sleep(25000);
      const beforeStop = log.bus.length;
      const rec = await r.stop();
      return { id, rec, log, secondStart, liveStatus, busAfterStop: log.bus.slice(beforeStop), stateAfter: r.state, currentAfter: r.current, ...(await dump(id)) };
    });
    const { rec, segs, log } = out;
    check('rotation: start() while recording is refused with a UserError', out.secondStart.startsWith('UserError'), out.secondStart);
    check('rotation: the recording is stored with status recording while live', out.liveStatus === 'recording');
    check('rotation: stop() returns the finished Recording, status done', rec && rec.status === 'done' && rec.endedAt > rec.createdAt && out.rec.status === 'done');
    check('rotation: recorder is idle with no current recording after stop', out.stateAfter === 'idle' && out.currentAfter === null);
    check('rotation: at least 2 segments stored', segs.length >= 2, `${segs.length} segments`);
    check('rotation: segmentCount and segment events match the stored segments', rec.segmentCount === segs.length && log.segments.length === segs.length, `count ${rec.segmentCount}, events ${log.segments.join(',')}`);
    checkSegments('rotation', segs);
    const sumAudio = segs.reduce((n, s) => n + s.audioMs, 0), sumBytes = segs.reduce((n, s) => n + s.bytes, 0);
    check('rotation: audioMs and bytes on the recording equal the segment totals', rec.audioMs === sumAudio && rec.bytes === sumBytes, `audioMs ${rec.audioMs}/${sumAudio}, bytes ${rec.bytes}/${sumBytes}`);
    check('rotation: sum of audioMs within 15% of elapsedMs', Math.abs(sumAudio - rec.elapsedMs) / rec.elapsedMs < 0.15, `audio ${sec(sumAudio)}, elapsed ${sec(rec.elapsedMs)}`);
    check('rotation: elapsedMs is the real recording time', Math.abs(rec.elapsedMs - 25000) < 1500 && rec.elapsedMs === rec.endedAt - rec.createdAt, sec(rec.elapsedMs));
    const bps = sumBytes / (sumAudio / 1000);
    check('rotation: size is consistent with 12 kbps (under 2.5 KB per second)', bps < 2500 && bps > 500, `${Math.round(bps)} bytes/s, ${(bps * 8 / 1000).toFixed(1)} kbps, bitrate ${rec.bitrate}`);
    const joins = segs.slice(1).map((s, i) => s.startWall - segs[i].endWall);
    check('rotation: each segment starts where the previous one ended (no audio lost between files)', joins.every((d) => Math.abs(d) < 400), `gaps ${joins.join(', ')} ms`);
    check('rotation: no loose chunks left after stop', out.looseChunks.length === 0, out.looseChunks.join(','));
    check('rotation: bus recordings-changed emitted after the recording was finished', out.busAfterStop.some((e) => e.id === out.id && e.state === 'idle'), JSON.stringify(out.busAfterStop));
    const rate = log.levels.length / 25;
    check('rotation: level events arrive about 10 times a second with speech detected', rate > 6 && rate < 16 && log.levels.some((l) => l.speaking), `${rate.toFixed(1)}/s`);
    check('rotation: no error events', log.errors.length === 0, log.errors.join(' | '));
  } finally { await browser.close(); }
}

// ---------------------------------------------------------------- 2. silence skipping and the timeline

async function scenarioSilence(base) {
  // Start 28 s into the fixture so a 50 s recording covers 11 s of speech, the long silence, then speech.
  const wav = join(SCRATCH, 'gaps-from-28s.wav');
  const cut = run('ffmpeg', ['-y', '-v', 'error', '-ss', '28', '-i', GAPS, '-c', 'copy', wav]);
  if (cut.status !== 0) { check('silence: fixture prepared', false, cut.stderr); return; }
  const browser = await launch(wav);
  try {
    const page = await openPage(await browser.newContext(), base, 'silence');
    const out = await page.evaluate(async () => {
      const { r, log, sleep, dump } = window.T;
      // Default setting skipSilence 'allday' + mode 'allday' turns silence skipping on.
      // Segment length 10 s: the first rotation becomes due just before the long silence, so it should be cut
      // in that pause (about 12 s in) and not at the 16 s limit.
      const id = await r.start({ title: 'All day test', kind: 'other', mode: 'allday', _test: { segmentSeconds: 10, rotateGraceSeconds: 6 } });
      await sleep(50000);
      const rec = await r.stop();
      return { id, rec, log, ...(await dump(id)) };
    });
    const { rec, segs, log } = out;
    const quiet = log.levels.filter((l) => !l.speaking).length / Math.max(1, log.levels.length);
    console.log(`# silence: ${segs.length} segments, elapsed ${sec(rec.elapsedMs)}, kept ${sec(rec.audioMs)}, ${(quiet * 100).toFixed(0)}% of level reports were quiet`);
    check('silence: recording has skipSilence on and finished', rec.skipSilence === true && rec.status === 'done');
    checkSegments('silence', segs);
    check('silence: audioMs is clearly less than elapsedMs', rec.audioMs < rec.elapsedMs - 10000, `kept ${sec(rec.audioMs)} of ${sec(rec.elapsedMs)}`);
    check('silence: but the speech is kept (more than 25 s of audio)', rec.audioMs > 25000, sec(rec.audioMs));
    check('silence: some segment has more than one timeline entry', segs.some((s) => s.timeline.length > 1), segs.map((s) => s.timeline.length).join(','));
    const all = segs.flatMap((s) => s.timeline.map((e) => e.wall));
    check('silence: wall times in the timeline are increasing across the whole recording', all.every((w, i) => i === 0 || w > all[i - 1]), all.map((w) => w - all[0]).join(','));
    // The jump in wall time at a resume, beyond the audio recorded in between, is the silence that was skipped.
    const jumps = segs.flatMap((s) => s.timeline.slice(1).map((e, i) => Math.round((e.wall - s.timeline[i].wall) - (e.t - s.timeline[i].t) * 1000)));
    check('silence: the timeline shows the long silence that was skipped (between 12 and 22 s)', jumps.some((j) => j > 12000 && j < 22000), `skipped ${jumps.join(', ')} ms`);
    check('silence: nothing shorter than 3 s was skipped', jumps.every((j) => j > 0), jumps.join(','));
    const vol = (file, from) => {
      const m = run('ffmpeg', ['-hide_banner', '-v', 'info', '-i', file, '-af', `atrim=start=${from.toFixed(3)},volumedetect`, '-f', 'null', '-']).stderr.match(/mean_volume: (-?[\d.]+) dB/);
      return m ? Number(m[1]) : NaN;
    };
    const first = segs[0];
    const whole = first?.probe ? vol(first.probe.file, 0) : NaN, tail = first?.probe ? vol(first.probe.file, first.probe.durationMs / 1000 - 0.12) : NaN;
    check('silence: a due rotation waits for a pause in speech (first segment cut about 12 s in, before the limit)', first && first.audioMs > 10500 && first.audioMs < 14000, first ? sec(first.audioMs) : '');
    check('silence: that cut lands in the quiet, so no word is split between files', tail < whole - 15, `last 120 ms ${tail} dB, whole segment ${whole} dB`);
    // After the skipped silence the recorder must already be running when the first word arrives: the file
    // continues with a short quiet lead-in (the 0.6 s delay line), then speech.
    const resumed = segs.find((x) => x.timeline.length > 1);
    if (resumed?.probe) {
      const t = resumed.timeline[1].t;
      const slice = (from, len) => {
        const m = run('ffmpeg', ['-hide_banner', '-v', 'info', '-i', resumed.probe.file, '-af', `atrim=start=${from.toFixed(3)}:duration=${len},volumedetect`, '-f', 'null', '-']).stderr.match(/mean_volume: (-?[\d.]+) dB/);
        return m ? Number(m[1]) : NaN;
      };
      const leadIn = slice(t + 0.05, 0.25), after = slice(t + 0.7, 1.5);
      check('silence: speech onset is not clipped after skipped silence (quiet lead-in, then speech)', leadIn < -50 && after > -35, `first 0.3 s after resume ${leadIn} dB, then ${after} dB`);
    } else check('silence: speech onset is not clipped after skipped silence (quiet lead-in, then speech)', false, 'no resumed segment to inspect');
    check('silence: no loose chunks and no errors', out.looseChunks.length === 0 && log.errors.length === 0, log.errors.join(' | '));
  } finally { await browser.close(); }
}

// ---------------------------------------------------------------- 3. crash recovery

async function scenarioCrash(base) {
  const browser = await launch(GAPS);
  try {
    const context = await browser.newContext();
    const first = await openPage(context, base, 'crash-1');
    const id = await first.evaluate(async () => {
      const id = await window.T.r.start({ title: 'Crash test', kind: 'sermon', mode: 'session' });
      await window.T.sleep(6000);
      return id;
    });
    await first.close();   // no stop(): the page just goes away

    const second = await openPage(context, base, 'crash-2');
    const out = await second.evaluate(async (id) => {
      const { r, db, log, dump } = window.T;
      const before = await db.getRecording(id);
      const chunksBefore = await db.listChunkSegments(id);
      const recovered = await r.recoverInterrupted();
      const again = await r.recoverInterrupted();
      return { before, chunksBefore, recovered, again: again.length, log, ...(await dump(id)) };
    }, id);
    const { rec, segs } = out;
    check('crash: before recovery the recording is still marked recording, with loose chunks', out.before.status === 'recording' && out.chunksBefore.length >= 1, `${out.before.status}, chunks in segments ${out.chunksBefore.join(',')}`);
    check('crash: recoverInterrupted() returns the recording', out.recovered.length === 1 && out.recovered[0].id === id, `${out.recovered.length} returned`);
    check('crash: the recording is now done', rec.status === 'done' && out.recovered[0]?.status === 'done' && rec.endedAt >= rec.createdAt);
    check('crash: at least one segment marked truncated', segs.length >= 1 && segs.some((s) => s.truncated === true), `${segs.length} segments`);
    checkSegments('crash', segs, { truncated: true });
    check('crash: recovered audio is most of the 6 s that were recorded', rec.audioMs > 3000 && rec.audioMs < 7500, sec(rec.audioMs));
    check('crash: totals on the recording match the segments', rec.segmentCount === segs.length && rec.audioMs === segs.reduce((n, s) => n + s.audioMs, 0) && rec.bytes === segs.reduce((n, s) => n + s.bytes, 0));
    check('crash: the unexpected end is noted as a gap', rec.gaps.length === 1 && rec.gaps[0].resumedAt === null && /closed|restarted/.test(rec.gaps[0].reason), JSON.stringify(rec.gaps));
    check('crash: no loose chunks left, and a second recovery finds nothing', out.looseChunks.length === 0 && out.again === 0);
    check('crash: bus recordings-changed emitted for the recovered recording', out.log.bus.some((e) => e.id === id));
  } finally { await browser.close(); }
}

// ---------------------------------------------------------------- 4. pause, resume, ticks, single writer

async function scenarioPause(base) {
  const browser = await launch(GAPS);
  try {
    const context = await browser.newContext();
    const requested = [];
    context.on('request', (req) => requested.push(new URL(req.url()).pathname));
    const page = await openPage(context, base, 'pause');
    const id = await page.evaluate(() => window.T.r.start({ title: '', kind: 'meeting', mode: 'session' }));
    const usesWorklet = await page.evaluate(() => window.T.r._graph.fallback === false);
    // A second tab must not be able to record at the same time.
    const other = await openPage(context, base, 'pause-tab2');
    const otherStart = await other.evaluate(async () => {
      try { await window.T.r.start({ title: 'second tab' }); return 'started'; } catch (err) { return `${err.name}: ${err.message}`; }
    });
    await other.close();
    const out = await page.evaluate(async (id) => {
      const { r, log, sleep, dump } = window.T;
      await sleep(3000);
      r.pause();
      const statePaused = r.state;
      await sleep(3000);
      const pausedTotals = { ...r.current };
      r.resume();
      const stateResumed = r.state;
      await sleep(3000);
      const rec = await r.stop();
      return { rec, log, statePaused, stateResumed, pausedTotals, ...(await dump(id)) };
    }, id);
    const { rec, segs, log } = out;
    check('pause: the AudioWorklet VAD is in use (not the fallback meter)', usesWorklet === true);
    check('pause: the native recorder is never fetched in a browser', requested.includes('/js/recorder/web-recorder.js') && !requested.some((u) => u.includes('native-recorder')), requested.filter((u) => u.includes('/recorder/')).join(', '));
    check('pause: a second tab cannot start recording (Web Lock)', /^UserError: .*another tab/.test(otherStart), otherStart);
    check('pause: states go recording, paused, recording, idle', log.states.join(',') === 'recording,paused,recording,idle' && out.statePaused === 'paused' && out.stateResumed === 'recording', log.states.join(','));
    check('pause: tick events fire about once a second', log.ticks.length >= 7 && log.ticks.length <= 11, `${log.ticks.length} ticks in about 9.6 s`);
    const lastTick = log.ticks[log.ticks.length - 1] || {};
    check('pause: ticks carry elapsedMs, audioMs and bytes that grow', lastTick.elapsedMs > 7000 && lastTick.audioMs > 4000 && lastTick.bytes > 2000 && log.ticks.every((t, i) => i === 0 || t.elapsedMs > log.ticks[i - 1].elapsedMs), JSON.stringify(lastTick));
    check('pause: default title is filled in', /^Meeting, /.test(rec.title), rec.title);
    check('pause: one segment with a second timeline entry at the resume', segs.length === 1 && segs[0].timeline.length === 2, JSON.stringify(segs[0]?.timeline));
    checkSegments('pause', segs);
    const tl = segs[0]?.timeline || [];
    const skipped = tl.length === 2 ? (tl[1].wall - tl[0].wall) - tl[1].t * 1000 : NaN;
    check('pause: the timeline shows about 3 s left out', Math.abs(skipped - 3000) < 400, `${Math.round(skipped)} ms, resume at t=${tl[1]?.t}`);
    check('pause: audioMs leaves out the paused time', rec.audioMs > 5200 && rec.audioMs < 7400 && rec.elapsedMs > 8700, `audio ${sec(rec.audioMs)}, elapsed ${sec(rec.elapsedMs)}`);
    check('pause: no loose chunks and no errors', out.looseChunks.length === 0 && log.errors.length === 0, log.errors.join(' | '));
  } finally { await browser.close(); }
}

// ---------------------------------------------------------------- 5. interruptions and the fallback meter

async function scenarioInterrupt(base) {
  const browser = await launch(GAPS);
  try {
    const page = await openPage(await browser.newContext(), base, 'interrupt');
    const out = await page.evaluate(async () => {
      const { r, db, log, sleep, dump } = window.T;
      const id = await r.start({ title: 'Interrupt test', kind: 'meeting', mode: 'session', _test: { forceVadFallback: true, frozenSeconds: 2.5 } });
      await sleep(3000);
      const usedFallback = r._graph.fallback;
      const levelsSoFar = log.levels.length;

      // (a) The audio engine is suspended, as a phone does for a call. The person presses Resume.
      await r._graph.ctx.suspend();
      await sleep(500);
      const a = { state: r.state, dbStatus: (await db.getRecording(id)).status, reasons: [...log.interrupted] };
      await sleep(1500);
      await r.resume();
      const aAfter = { state: r.state, resumed: log.resumed };
      await sleep(3000);

      // (b) The microphone goes away (unplugged). Another one is available, so recording continues by itself.
      const track = r._stream.getAudioTracks()[0];
      track.stop();
      track.dispatchEvent(new Event('ended'));
      const b = { state: r.state };
      await sleep(2500);
      const bAfter = { state: r.state, resumed: log.resumed, newTrack: r._stream.getAudioTracks()[0] !== track && r._stream.getAudioTracks()[0].readyState };
      await sleep(2500);

      // (c) The device sleeps (lid closed): nothing runs for a while. Imitated by blocking the page for 3.2 s
      // with the limit lowered to 2.5 s. Unlike a real sleep the audio thread keeps recording meanwhile, so
      // the file of that segment is 3.2 s longer than its clock says; the checks below allow for that.
      const freezeAt = Date.now();
      while (Date.now() - freezeAt < 3200) { /* block */ }
      await sleep(1500);
      const c = { state: r.state, resumed: log.resumed, freezeAt, reason: log.interrupted[2] };
      await sleep(1500);
      const rec = await r.stop();
      return { rec, log, usedFallback, levelsSoFar, a, aAfter, b, bAfter, c, ...(await dump(id)) };
    });
    const { rec, segs, log } = out;
    check('interrupt: fallback meter (AnalyserNode) delivers level events', out.usedFallback === true && out.levelsSoFar >= 15 && log.levels.some((l) => l.speaking && l.rms > 0), `${out.levelsSoFar} level events in 3 s`);
    check('interrupt: a suspended audio engine interrupts the recording and stores that status', out.a.state === 'interrupted' && out.a.dbStatus === 'interrupted' && out.a.reasons.length === 1, JSON.stringify(out.a));
    check('interrupt: resume() continues the recording and emits resumed', out.aAfter.state === 'recording' && out.aAfter.resumed === 1, JSON.stringify(out.aAfter));
    check('interrupt: a lost microphone interrupts, then recording continues by itself on a new microphone', out.b.state === 'interrupted' && out.bAfter.state === 'recording' && out.bAfter.resumed === 2 && out.bAfter.newTrack === 'live', JSON.stringify([out.b, out.bAfter]));
    const g3 = rec.gaps[2] || {};
    check('interrupt: a sleeping device is noticed and recording continues by itself afterwards', out.c.state === 'recording' && out.c.resumed === 3 && /sleep/.test(out.c.reason || ''), JSON.stringify(out.c));
    check('interrupt: the sleep gap starts when the page stopped and ends when it came back', Math.abs(g3.at - out.c.freezeAt) < 1100 && g3.resumedAt - out.c.freezeAt > 3100 && g3.resumedAt - out.c.freezeAt < 4500, `at ${g3.at - out.c.freezeAt} ms, resumed ${g3.resumedAt - out.c.freezeAt} ms after the block began`);
    check('interrupt: all gaps are stored with a reason and a resume time', rec.gaps.length === 3 && rec.gaps.every((g) => g.reason && g.resumedAt > g.at), JSON.stringify(rec.gaps));
    check('interrupt: four segments, one per stretch of recording', segs.length === 4 && rec.segmentCount === 4 && rec.status === 'done', `${segs.length} segments`);
    checkSegments('interrupt', segs, { extraMs: { 2: 3200 } });
    const silentTail = segs[2]?.probe ? run('ffmpeg', ['-hide_banner', '-v', 'info', '-i', segs[2].probe.file, '-af', 'volumedetect', '-f', 'null', '-']).stderr.match(/mean_volume: (-?[\d.]+) dB/) : null;
    check('interrupt: the segment recorded from the new microphone contains sound', silentTail && Number(silentTail[1]) > -60, silentTail ? `mean ${silentTail[1]} dB` : 'no volume reading');
    check('interrupt: states alternate recording and interrupted, then idle', log.states.join(',') === 'recording,interrupted,recording,interrupted,recording,interrupted,recording,idle', log.states.join(','));
    check('interrupt: no loose chunks and no error events', out.looseChunks.length === 0 && log.errors.length === 0, log.errors.join(' | '));
  } finally { await browser.close(); }
}

// ---------------------------------------------------------------- 6. staying alive without anyone watching

async function scenarioResilience(base) {
  const browser = await launch(GAPS);
  try {
    const page = await openPage(await browser.newContext(), base, 'resilience');
    const out = await page.evaluate(async () => {
      const { r, log, sleep } = window.T;
      // Storage protection is asked for at every start until the browser agrees (it says no on a first visit).
      let persistCalls = 0;
      const realPersist = navigator.storage.persist.bind(navigator.storage);
      navigator.storage.persist = () => { persistCalls++; return realPersist(); };
      const first = await r.start({ title: 'Persist 1', kind: 'other', mode: 'session' });
      await sleep(1200);
      await r.stop();
      const persistedAfterFirst = await navigator.storage.persisted();
      const callsAfterFirst = persistCalls;

      const id = await r.start({ title: 'Resilience test', kind: 'meeting', mode: 'session', _test: { frozenSeconds: 2.5 } });
      await sleep(3000);
      const callsAfterSecond = persistCalls;

      // (a) The microphone drops out and is not back yet when the first automatic attempt runs. A device
      // change arrives right after that failed attempt. Then nothing else happens.
      const realGum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      let micBackAt = Infinity; const gumCalls = []; const t0 = performance.now();
      navigator.mediaDevices.getUserMedia = async (c) => {
        gumCalls.push(Math.round(performance.now() - t0));
        if (performance.now() < micBackAt) throw new DOMException('Requested device not found', 'NotFoundError');
        return realGum(c);
      };
      micBackAt = performance.now() + 1400;
      let track = r._stream.getAudioTracks()[0];
      track.stop(); track.dispatchEvent(new Event('ended'));
      await sleep(1600);
      const a1 = { state: r.state, calls: gumCalls.length };
      navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
      await sleep(1500);
      const a = { ...a1, stateAfterDeviceChange: r.state, resumed: log.resumed, gumCalls: [...gumCalls] };

      // (b) Same dropout, but no event at all follows the failed attempt: only the retry timer can help.
      await sleep(1500);
      gumCalls.length = 0;
      micBackAt = performance.now() + 2500;
      track = r._stream.getAudioTracks()[0];
      track.stop(); track.dispatchEvent(new Event('ended'));
      await sleep(3000);
      const b1 = r.state;
      await sleep(5500);
      const b = { stateAt3s: b1, stateAt8s: r.state, resumed: log.resumed, attempts: gumCalls.length };
      navigator.mediaDevices.getUserMedia = realGum;
      await sleep(2000);

      // (c) Pause, then the device sleeps. Coming back must not start recording again by itself.
      r.pause();
      await sleep(1500);
      const audioPaused = r._totals().audioMs;
      const block = Date.now();
      while (Date.now() - block < 3200) { /* block */ }
      await sleep(2500);
      const c = { state: r.state, writer: !!r._writer, grew: r._totals().audioMs - audioPaused, interruptions: log.interrupted.length, resumed: log.resumed };
      // The microphone goes away while paused: still paused afterwards.
      track = r._stream.getAudioTracks()[0];
      track.stop(); track.dispatchEvent(new Event('ended'));
      await sleep(2500);
      const c2 = { state: r.state, writer: !!r._writer, grew: r._totals().audioMs - audioPaused, live: r._stream.getAudioTracks()[0].readyState };
      r.resume();
      await sleep(2500);
      const c3 = { state: r.state, grew: r._totals().audioMs - audioPaused };

      // (d) The audio engine goes silent while still claiming to run. One interruption, a new engine, and on.
      const graphBefore = r._graph;
      const before = log.interrupted.length;
      graphBefore._worklet.port.onmessage = null;
      await sleep(16000);
      const d = { state: r.state, newGraph: r._graph !== graphBefore, interruptions: log.interrupted.length - before, reason: log.interrupted[before] };
      const rec = await r.stop();
      return { first, id, rec, log, persistedAfterFirst, callsAfterFirst, callsAfterSecond, a, b, c, c2, c3, d };
    });
    const { rec, log } = out;
    check('resilience: storage protection is asked for again at the next start while the browser has not agreed',
      out.callsAfterFirst === 1 && (out.persistedAfterFirst ? out.callsAfterSecond === 1 : out.callsAfterSecond === 2),
      `persisted after first: ${out.persistedAfterFirst}, persist() calls ${out.callsAfterFirst} then ${out.callsAfterSecond}`);
    check('resilience: a device change right after a failed attempt is not thrown away', out.a.state === 'interrupted' && out.a.calls >= 1 && out.a.stateAfterDeviceChange === 'recording' && out.a.resumed === 1, JSON.stringify(out.a));
    check('resilience: with no further event, recording still continues by itself once the microphone is back', out.b.stateAt3s === 'interrupted' && out.b.stateAt8s === 'recording' && out.b.resumed === 2 && out.b.attempts >= 2, JSON.stringify(out.b));
    check('resilience: a sleep while paused comes back paused, with nothing being recorded', out.c.state === 'paused' && out.c.writer === false && out.c.grew < 100 && out.c.interruptions === 3, JSON.stringify(out.c));
    check('resilience: a lost microphone while paused comes back paused on a new microphone', out.c2.state === 'paused' && out.c2.writer === false && out.c2.grew < 100 && out.c2.live === 'live', JSON.stringify(out.c2));
    check('resilience: Resume after that records again', out.c3.state === 'recording' && out.c3.grew > 1000, JSON.stringify(out.c3));
    check('resilience: a silent audio engine is replaced once instead of stopping and starting for ever', out.d.state === 'recording' && out.d.newGraph === true && out.d.interruptions === 1 && /stopped sending sound/.test(out.d.reason || ''), JSON.stringify(out.d));
    check('resilience: every gap is closed and the recording is stored', rec.status === 'done' && rec.gaps.length === 5 && rec.gaps.every((g) => g.resumedAt > g.at), JSON.stringify(rec.gaps));
    check('resilience: no error events', log.errors.length === 0, log.errors.join(' | '));
  } finally { await browser.close(); }
}

// ---------------------------------------------------------------- 7. a second window while recording

async function scenarioSecondWindow(base) {
  const browser = await launch(GAPS);
  try {
    const context = await browser.newContext();
    const a = await openPage(context, base, 'window-A');
    const b = await openPage(context, base, 'window-B');
    const id = await a.evaluate(async () => {
      const id = await window.T.r.start({ title: 'Two windows', kind: 'meeting', mode: 'session' });
      await window.T.sleep(5000);
      return id;
    });
    // Window A's heartbeat is over a minute old (its page was frozen in the background) but it is still the
    // writer. Longhand starts in window B and runs crash recovery.
    const rb = await b.evaluate(async (id) => {
      const { r, db } = window.T;
      await db.patchRecording(id, { heartbeatAt: Date.now() - 120000 });
      const chunksBefore = await db.listChunkSegments(id);
      const recovered = await r.recoverInterrupted();
      return { chunksBefore, recovered: recovered.length, status: (await db.getRecording(id)).status, segs: (await db.listSegmentMeta(id)).length, chunksAfter: await db.listChunkSegments(id) };
    }, id);
    check('second window: recovery leaves a recording alone while another window is still writing it, even with a stale heartbeat',
      rb.recovered === 0 && rb.status === 'recording' && rb.segs === 0 && rb.chunksBefore.length === 1 && rb.chunksAfter.length === 1, JSON.stringify(rb));

    // Even if the first chunks of a live segment are taken and stored by someone else, the writer must not
    // replace that playable part with a file that has no header.
    const fin = await a.evaluate(async (id) => {
      const { r, db, log, sleep, dump } = window.T;
      const chunks = await db.getChunks(id, 0);
      const head = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
      let off = 0; for (const c of chunks) { head.set(new Uint8Array(c), off); off += c.byteLength; }
      const now = Date.now();
      await db.putSegment({ recId: id, idx: 0, startWall: now - 5000, endWall: now, audioMs: 5000, bytes: head.byteLength, mime: 'audio/webm', timeline: [{ t: 0, wall: now - 5000 }], truncated: true, data: head.buffer });
      await sleep(4500);
      const rec = await r.stop();
      return { rec, errors: log.errors, headBytes: head.byteLength, ...(await dump(id)) };
    }, id);
    check('second window: a segment whose first chunks were taken is stored whole, not as a headerless tail',
      fin.segs.length === 1 && fin.segs[0].bytes > fin.headBytes && fin.rec.status === 'done' && fin.errors.length === 0, `${fin.segs.length} segments, ${fin.segs[0]?.bytes} bytes (head ${fin.headBytes}), errors: ${fin.errors.join(' | ')}`);
    checkSegments('second-window', fin.segs);
    check('second window: that segment holds the whole recording', fin.segs[0]?.probe?.durationMs > 8500, sec(fin.segs[0]?.probe?.durationMs || 0));

    // Recovery that finds leftover chunks for a segment that is already stored joins them to it.
    const merged = await b.evaluate(async (id) => {
      const { r, db, dump } = window.T;
      const seg = await db.getSegment(id, 0);
      const cut = Math.floor(seg.data.byteLength * 0.45);
      await db.putSegment({ ...seg, data: seg.data.slice(0, cut), bytes: cut, audioMs: 4000, truncated: true });
      await db.appendChunk(id, 0, 7, seg.data.slice(cut));
      const recovered = await r.recoverInterrupted();
      const again = await r.recoverInterrupted();
      return { full: seg.data.byteLength, cut, recovered: recovered.length, again: again.length, ...(await dump(id)) };
    }, id);
    check('second window: leftover chunks of a stored segment are joined to it, never written over it',
      merged.recovered === 1 && merged.again === 0 && merged.segs.length === 1 && merged.segs[0].bytes === merged.full && merged.looseChunks.length === 0, `${merged.segs[0]?.bytes} of ${merged.full} bytes, cut at ${merged.cut}`);
    const mp = merged.segs[0] ? probe('second-window-merged.webm', merged.segs[0].b64) : null;
    check('second window: the joined segment decodes and has its full length', mp?.ok && mp.durationMs > 8500 && Math.abs(mp.durationMs - merged.segs[0].audioMs) < 900, mp ? `file ${sec(mp.durationMs)}, audioMs ${sec(merged.segs[0].audioMs)}` : 'no segment');

    // The recording is deleted in window B while window A records it.
    const id2 = await a.evaluate(async () => {
      const id = await window.T.r.start({ title: 'Deleted elsewhere', kind: 'meeting', mode: 'session', _test: { segmentSeconds: 4, rotateGraceSeconds: 1 } });
      await window.T.sleep(7000);
      return id;
    });
    await b.evaluate((id) => window.T.db.deleteRecording(id), id2);
    const del = await a.evaluate(async (id) => {
      const { r, db, log, sleep } = window.T;
      const t0 = Date.now();
      while (r.state !== 'idle' && Date.now() - t0 < 16000) await sleep(250);
      await sleep(500);
      return { state: r.state, tookMs: Date.now() - t0, errors: log.errors, rec: await db.getRecording(id), segs: (await db.listSegmentMeta(id)).length, chunks: (await db.listChunkSegments(id)).length, current: r.current };
    }, id2);
    check('second window: a recording deleted in another window stops with a plain message', del.state === 'idle' && del.current === null && del.errors.some((m) => /deleted in another/.test(m)), `${del.state} after ${sec(del.tookMs)}; ${del.errors.join(' | ')}`);
    check('second window: nothing of the deleted recording is left in storage', del.rec === null && del.segs === 0 && del.chunks === 0, `${del.segs} segments, ${del.chunks} chunk sets`);
  } finally { await browser.close(); }
}

// ----------------------------------------------------------------

const scenarios = [
  ['1', scenarioRotation], ['2', scenarioSilence], ['3', scenarioCrash], ['4', scenarioPause], ['5', scenarioInterrupt],
  ['6', scenarioResilience], ['7', scenarioSecondWindow],
];
const { server, port } = await startServer(0);
const base = `http://127.0.0.1:${port}`;
try {
  for (const [n, fn] of scenarios) {
    if (only.length && !only.includes(n)) continue;
    try { await fn(base); } catch (err) { check(`scenario ${n} ran to the end`, false, err.stack || err.message); }
  }
} finally {
  server.close();
}
console.log(failed ? `\n${failed} check(s) FAILED` : '\nall recorder checks passed');
process.exit(failed ? 1 : 0);
