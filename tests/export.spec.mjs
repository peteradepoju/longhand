// Export module checks. Run: node tests/export.spec.mjs
// Prints one line per check and exits non-zero when any check fails.
//
// Real in this spec: audio recorded by MediaRecorder from the fake microphone, IndexedDB, the Word, PDF and
// audio files (inspected with unzip, pdftotext, LibreOffice and ffprobe/ffmpeg when installed).
// Mocked in this spec: Google sign-in and the Google Drive upload (page.route), the save dialog and the share
// sheet (no real dialogs in headless Chromium), and the transcription module (stubbed: getParagraphs).
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../scripts/serve.mjs';

// Playwright is installed globally on the build machine. A bare ESM import does not search NODE_PATH, but
// require does, and it also finds an ordinary local install.
const { chromium } = createRequire(import.meta.url)('playwright');

const here = dirname(fileURLToPath(import.meta.url));
const WAV = join(here, 'fixtures', 'meeting.wav');
const SCRATCH = process.env.LONGHAND_SCRATCH || mkdtempSync(join(tmpdir(), 'longhand-export-'));
mkdirSync(SCRATCH, { recursive: true });

let failed = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`ok - ${name}`);
  else { failed++; console.log(`FAIL - ${name}${detail ? ' :: ' + String(detail).slice(0, 600) : ''}`); }
}
const run = (cmd, args, opts = {}) => spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
const has = (cmd) => run('which', [cmd]).status === 0;
const save = (name, b64) => { const f = join(SCRATCH, name); writeFileSync(f, Buffer.from(b64, 'base64')); return f; };

/** Seconds of audio that actually decode, and anything ffmpeg complained about while decoding. */
function decodeAudio(file) {
  const r = run('ffmpeg', ['-hide_banner', '-v', 'error', '-stats', '-i', file, '-f', 'null', '-']);
  const times = [...r.stderr.matchAll(/time=(\d+):(\d+):(\d+\.\d+)/g)];
  const last = times[times.length - 1];
  const seconds = last ? Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3]) : NaN;
  const errors = r.stderr.split(/[\r\n]+/).filter((l) => l.trim() && !/time=|^size=|^video:|^audio:/.test(l.trim())).join('\n');
  return { seconds, errors, status: r.status };
}
const containerSeconds = (file) => Number(run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]).stdout.trim());
const codecName = (file) => run('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', file]).stdout.trim();

// The policy index.html carries (CONTRACT.md). The test page uses it so a library that needs eval, or a
// request the policy would block, fails here and not in front of a client.
const CSP = "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' https://accounts.google.com; style-src 'self' 'unsafe-inline'; "
  + "img-src 'self' data: blob:; media-src 'self' blob:; worker-src 'self' blob:; frame-src https://accounts.google.com; "
  + "connect-src 'self' blob: data: https://api.groq.com https://api.openai.com https://generativelanguage.googleapis.com "
  + 'https://api.elevenlabs.io https://api.anthropic.com https://huggingface.co https://*.huggingface.co https://*.hf.co '
  + 'https://cdn-lfs.huggingface.co https://www.googleapis.com https://accounts.google.com https://oauth2.googleapis.com *;';

const STT_STUB = 'export async function getParagraphs(recId) { globalThis.__sttCalls = (globalThis.__sttCalls || 0) + 1; '
  + 'return (globalThis.__paras && globalThis.__paras[recId]) || []; }';

// A tiny stand-in for Google Identity Services. window.__gsiMode picks what the "pop-up" does.
const FAKE_GSI = `
  window.__gsiInits = [];
  window.google = { accounts: { oauth2: {
    initTokenClient(cfg) {
      window.__gsiInits.push({ client_id: cfg.client_id, scope: cfg.scope, hasErrorCallback: typeof cfg.error_callback === 'function' });
      return { requestAccessToken() {
        setTimeout(() => {
          if (window.__gsiMode === 'closed') cfg.error_callback({ type: 'popup_closed', message: 'Popup window closed' });
          else cfg.callback({ access_token: 'ya29.test-token', expires_in: 3599, scope: cfg.scope, token_type: 'Bearer' });
        }, 5);
      } };
    },
    hasGrantedAllScopes: () => true,
  } } };`;

async function routeCommon(context, drive) {
  await context.route('**/__export_test.html', (route) => route.fulfill({
    status: 200, contentType: 'text/html; charset=utf-8', headers: { 'content-security-policy': CSP },
    body: '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>export test</title></head><body></body></html>',
  }));
  await context.route('**/js/stt/index.js', (route) => route.fulfill({ status: 200, contentType: 'text/javascript', body: STT_STUB }));
  await context.route('https://accounts.google.com/gsi/client', (route) => route.fulfill({ status: 200, contentType: 'text/javascript', body: FAKE_GSI }));
  await context.route('https://www.googleapis.com/upload/drive/v3/files**', async (route) => {
    const req = route.request();
    drive.requests.push({ url: req.url(), method: req.method(), headers: await req.allHeaders(), body: req.postDataBuffer() });
    const cors = { 'access-control-allow-origin': '*' };
    if (drive.failNext) {
      const status = drive.failNext; drive.failNext = 0;
      return route.fulfill({ status, contentType: 'application/json', headers: cors, body: JSON.stringify({ error: { code: status, message: 'Invalid Credentials', errors: [{ reason: 'authError' }] } }) });
    }
    const n = drive.requests.length;
    return route.fulfill({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify({ id: `doc${n}`, webViewLink: `https://docs.google.com/document/d/doc${n}/edit?usp=drivesdk` }) });
  });
}

const server = await startServer(0);
const origin = `http://127.0.0.1:${server.port}`;
const browser = await chromium.launch({
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${WAV}`],
});

try {
  const drive = { requests: [], failNext: 0 };
  const context = await browser.newContext({ locale: 'en-US', timezoneId: 'America/Chicago', acceptDownloads: true });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  await routeCommon(context, drive);
  const page = await context.newPage();
  const pageErrors = [];
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  await page.goto(`${origin}/__export_test.html`);
  await page.evaluate(() => {
    window.__csp = [];
    document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
    window.b64 = async (blob) => {
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let s = '';
      for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      return btoa(s);
    };
    window.msg = async (fn) => { try { await fn(); return { threw: false }; } catch (e) { return { threw: true, name: e.name, message: e.message }; } };
  });

  // ---------- fixtures: real audio from the fake microphone, then records in IndexedDB ----------
  const AAC = [0, 1, 2].map((i) => {
    const f = join(SCRATCH, `src-${i}.aac`);
    run('ffmpeg', ['-y', '-v', 'error', '-ss', String(i * 6), '-t', '6', '-i', WAV, '-ac', '1', '-ar', '16000', '-c:a', 'aac', '-b:a', '24k', '-f', 'adts', f]);
    return readFileSync(f).toString('base64');
  });

  const setup = await page.evaluate(async (aac) => {
    const db = await import('/js/core/db.js');
    const settings = await import('/js/core/settings.js');
    await settings.loadSettings();

    const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: true } });
    const mime = 'audio/webm;codecs=opus';
    // Three separate MediaRecorder runs, as the recorder makes them: each is a standalone file with its own header.
    const recordOne = (ms) => new Promise((resolve, reject) => {
      const mr = new MediaRecorder(stream, { mimeType: mime, audioBitsPerSecond: 12000 });
      const chunks = [];
      mr.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
      mr.onerror = (e) => reject(e.error || new Error('recorder error'));
      mr.onstop = async () => resolve(await new Blob(chunks).arrayBuffer());
      mr.start(1000);
      setTimeout(() => mr.stop(), ms);
    });
    const audio = await Promise.all([recordOne(6000), recordOne(6200), recordOne(6400)]);
    stream.getTracks().forEach((t) => t.stop());

    const base = new Date(2027, 0, 3, 10, 30, 0).getTime();
    const starts = [base, base + 6000, base + 25 * 60000];          // the third part comes after a 13 minute gap
    const fromB64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0)).buffer;

    const makeRecording = async (id, title, kind, buffers, segMime, extra = {}) => {
      let bytes = 0;
      for (let i = 0; i < buffers.length; i++) {
        bytes += buffers[i].byteLength;
        await db.putSegment({
          recId: id, idx: i, startWall: starts[i], endWall: starts[i] + 6000, audioMs: 6000, bytes: buffers[i].byteLength,
          mime: segMime, timeline: [{ t: 0, wall: starts[i] }], truncated: false, data: buffers[i].slice(0),
        });
      }
      await db.putRecording({
        id, title, kind, mode: 'session', createdAt: base, endedAt: base + 26 * 60000, status: 'done',
        elapsedMs: 26 * 60000, audioMs: buffers.length * 6000, bytes, mime: segMime, bitrate: 12000, skipSilence: false,
        segmentCount: buffers.length, heartbeatAt: base,
        gaps: buffers.length > 2 ? [{ at: base + 12 * 60000, reason: 'The microphone was disconnected.', resumedAt: base + 25 * 60000 }] : [],
        source: 'web',
        transcript: { status: 'done', engine: 'cloud', provider: 'groq', model: 'whisper-large-v3-turbo', segmentsDone: buffers.length, updatedAt: base, error: null },
        notes: { status: 'done', backend: 'anthropic', model: 'x', updatedAt: base, error: null },
        ...extra,
      });
    };

    await makeRecording('rec_meeting', 'Staff meeting', 'meeting', audio, mime);
    await makeRecording('rec_sermon', 'Anchored in Hope', 'sermon', audio, mime);
    await makeRecording('rec_basic', 'Sunday basic', 'sermon', audio, mime);
    await makeRecording('rec_plain', 'Plain one', 'other', audio, mime);
    await makeRecording('rec_single', 'Single part', 'meeting', [audio[0]], mime);
    await makeRecording('rec_aac', 'Phone recording', 'meeting', aac.map(fromB64), 'audio/aac', { source: 'native' });
    await makeRecording('rec_empty', 'Nothing yet', 'meeting', [], mime);

    const para = (n, at, text, speaker = null) => ({ id: 'P' + String(n).padStart(4, '0'), startWall: at, endWall: at + 3000, text, speaker });
    const meetingParas = [
      para(1, starts[0], "Good morning everyone, thanks for joining the quarterly planning meeting. Let's start with the launch timeline."),
      para(2, starts[0] + 4000, 'The new client portal is scheduled to go live on March fifteenth. Design is complete and development is about eighty percent done.'),
      para(3, starts[1] + 2000, 'The second topic is the budget. We agreed to move ten thousand dollars from events into paid media for the second quarter.', 'Speaker 2'),
      para(4, starts[2] + 1000, 'Finally, hiring. We decided to open one new account manager role.'),
      para(5, starts[2] + 4000, 'David will write the job description and share it with the team next week. That is everything, thank you all.'),
    ];
    const sermonParas = [
      para(1, starts[0], "Good morning church. Today's message is called Anchored in Hope. Please turn with me to Hebrews chapter six verse nineteen."),
      para(2, starts[0] + 4000, 'We have this hope as an anchor for the soul, firm and secure. Hope is not wishful thinking. Hope is confidence in the character of God.'),
      para(3, starts[1] + 2000, 'Romans chapter fifteen verse thirteen says, may the God of hope fill you with all joy and peace as you trust in him.'),
      para(4, starts[2] + 1000, 'Storms do not prove that God has left. Storms prove that you need an anchor.'),
      para(5, starts[2] + 4000, 'Let us pray together.'),
    ];
    window.__paras = { rec_meeting: meetingParas, rec_sermon: sermonParas, rec_basic: sermonParas, rec_plain: meetingParas, rec_single: meetingParas.slice(0, 2), rec_aac: meetingParas };

    // One TranscriptPart per segment, as the transcription module stores them.
    for (const [id, paras] of [['rec_meeting', meetingParas], ['rec_sermon', sermonParas]]) {
      const bySeg = [[paras[0], paras[1]], [paras[2]], [paras[3], paras[4]]];
      for (let i = 0; i < 3; i++) {
        await db.putTranscriptPart({ recId: id, segIdx: i, engine: 'cloud', provider: 'groq', model: 'whisper-large-v3-turbo', at: base,
          items: bySeg[i].map((p) => ({ startWall: p.startWall, endWall: p.endWall, text: p.text, speaker: p.speaker })) });
      }
    }

    await db.putNotes('rec_meeting', {
      generated_by: 'ai', backend: 'anthropic', model: 'claude-opus-5-6', kind: 'meeting', title: 'Quarterly planning',
      summary: 'The team reviewed the launch timeline, the budget and hiring.\n\nThe portal launch stays on March fifteenth.',
      topics: [{ title: 'Launch timeline and budget', start_para: 'P0001', end_para: 'P0003' }, { title: 'Hiring', start_para: 'P0004', end_para: 'P0005' }],
      key_points: [{ text: 'The client portal goes live on March fifteenth.', para_ids: ['P0002'] }, { text: 'Development is about eighty percent done.', para_ids: ['P0002'] }],
      decisions: [{ text: 'Move ten thousand dollars from events into paid media.', para_ids: ['P0003'] }],
      action_items: [
        { task: 'Update the forecast', owner: 'Sarah', due: 'Friday', para_ids: ['P0003'] },
        { task: 'Open the account manager role', owner: '', due: '', para_ids: ['P0004'] },
        { task: 'Write the job description', owner: 'David', due: '', para_ids: ['P0005'] },
        { task: 'Share it with the team', owner: '', due: 'next week', para_ids: ['P0005'] },
      ],
      sermon: null,
    });
    await db.putNotes('rec_sermon', {
      generated_by: 'ai', backend: 'anthropic', model: 'claude-opus-5-6', kind: 'sermon', title: 'Anchored in Hope',
      summary: 'Hope is an anchor for the soul because it rests on the character of God.',
      topics: [{ title: 'Opening and reading', start_para: 'P0001', end_para: 'P0002' }, { title: 'The anchor holds', start_para: 'P0003', end_para: 'P0005' }],
      key_points: [{ text: 'THIS KEY POINT MUST NOT PRINT', para_ids: ['P0002'] }],
      decisions: [], action_items: [],
      sermon: {
        scripture_refs: [{ ref: 'Hebrews 6:19', para_id: 'P0001' }, { ref: 'Romans 15:13', para_id: 'P0003' }, { ref: 'Hebrews 6:19', para_id: 'P0002' }],
        main_points: [{ text: 'Hope is confidence in the character of God.', para_ids: ['P0002'] }, { text: 'An anchor only works when it is attached to something that does not move.', para_ids: ['P0004'] }],
        quotes: [{ para_id: 'P0004', text: 'Storms prove that you need an anchor.' }],
      },
    });
    await db.putNotes('rec_basic', {
      generated_by: 'basic', backend: 'basic', model: null, kind: 'sermon', title: 'Sunday basic', summary: '',
      topics: [{ title: '10:30 AM to 10:31 AM', start_para: 'P0001', end_para: 'P0003' }, { title: '10:55 AM to 10:56 AM', start_para: 'P0004', end_para: 'P0005' }],
      key_points: [], decisions: [], action_items: [],
      sermon: { scripture_refs: [], main_points: [], quotes: [] },
    });
    return { sizes: audio.map((a) => a.byteLength), segB64: await Promise.all(audio.map((a) => window.b64(new Blob([a])))) };
  }, AAC);
  check('fixtures: three real MediaRecorder segments were recorded', setup.sizes.length === 3 && setup.sizes.every((n) => n > 3000), JSON.stringify(setup.sizes));

  const shape = (m) => m.blocks.map((b) => (b.type.startsWith('h') ? `${b.type}:${b.text}` : b.type));
  // An empty heading is a heading with nothing under it.
  const emptyHeadings = (m) => m.blocks.filter((b, i) => {
    const next = m.blocks[i + 1];
    if (b.type === 'h2') return !next || next.type === 'h2';
    if (b.type === 'h3') return !next || next.type.startsWith('h');
    return false;
  }).map((b) => b.text);

  // ---------- doc model ----------
  const models = await page.evaluate(async () => {
    const { buildDocModel } = await import('/js/export/index.js');
    return {
      meeting: await buildDocModel('rec_meeting'),
      sermon: await buildDocModel('rec_sermon'),
      basic: await buildDocModel('rec_basic'),
      plain: await buildDocModel('rec_plain'),
      notesOnly: await buildDocModel('rec_meeting', { includeTranscript: false }),
      transcriptOnly: await buildDocModel('rec_meeting', { includeNotes: false }),
      noTimes: await buildDocModel('rec_meeting', { timestamps: false }),
      injected: await buildDocModel('rec_meeting', { _test: { paragraphs: [{ id: 'P0001', startWall: new Date(2027, 0, 3, 9, 5).getTime(), endWall: 0, text: 'Injected paragraph.', speaker: null }] } }),
      empty: await buildDocModel('rec_empty'),
      sttCalls: window.__sttCalls,
      gaps: await (async () => {
        const { gapText } = await import('/js/export/docmodel.js');
        const t = new Date(2027, 0, 3, 10, 30, 20).getTime();
        return [gapText({ at: t, reason: 'Mic lost', resumedAt: t + 20000 }), gapText({ at: t, reason: '', resumedAt: null })];
      })(),
    };
  });
  const M = models.meeting;
  check('model: title, meta line (date, duration, kind) and file stem', M.title === 'Staff meeting' && M.meta.length === 3
    && /Jan 3, 2027, 10:30 AM/.test(M.meta[0]) && M.meta[1] === '18s' && M.meta[2] === 'Meeting' && M.stem === 'Staff-meeting_2027-01-03', JSON.stringify([M.title, M.meta, M.stem]));
  check('model: meeting order is Summary, Key points, Decisions, Action items, Transcript with topics and the gap in place',
    JSON.stringify(shape(M)) === JSON.stringify(['h2:Summary', 'p', 'p', 'h2:Key points', 'ul', 'h2:Decisions', 'ul', 'h2:Action items', 'ul', 'h2:Transcript',
      'h3:Launch timeline and budget', 'p', 'p', 'p', 'gap', 'h3:Hiring', 'p', 'p']), JSON.stringify(shape(M)));
  const actions = M.blocks[M.blocks.findIndex((b) => b.text === 'Action items') + 1].items;
  check('model: action items read "Task (owner, due)" with missing parts left out',
    JSON.stringify(actions) === JSON.stringify(['Update the forecast (Sarah, Friday)', 'Open the account manager role', 'Write the job description (David)', 'Share it with the team (next week)']), JSON.stringify(actions));
  const gap = M.blocks.find((b) => b.type === 'gap');
  check('model: gap line names both clock times and the reason', gap.text === 'Recording paused from 10:42 AM to 10:55 AM: The microphone was disconnected', gap.text);
  check('model: a pause inside one minute shows seconds, and one that never resumed says so',
    models.gaps[0] === 'Recording paused from 10:30:20 AM to 10:30:40 AM: Mic lost' && models.gaps[1] === 'Recording stopped at 10:30 AM and did not resume.', JSON.stringify(models.gaps));
  const firstPara = M.blocks.filter((b) => b.type === 'p' && b.time)[0];
  const spk = M.blocks.find((b) => b.type === 'p' && b.speaker);
  check('model: transcript paragraphs carry a plain-space clock label and the speaker', firstPara.time === '10:30 AM' && spk?.speaker === 'Speaker 2'
    && M.blocks.filter((b) => b.type === 'p' && b.time).at(-1).time === '10:55 AM', JSON.stringify([firstPara.time, spk?.speaker]));
  check('model: summary paragraphs have no clock label', M.blocks[1].time === '' && M.blocks[1].speaker === null);
  check('model: paragraphs came through the lazily imported transcription module', models.sttCalls >= 5, models.sttCalls);

  const S = models.sermon;
  check('model: sermon order is Summary, Scripture references, Main points, Notable quotes, Transcript',
    JSON.stringify(shape(S)) === JSON.stringify(['h2:Summary', 'p', 'h2:Scripture references', 'ul', 'h2:Main points', 'ol', 'h2:Notable quotes', 'ul', 'h2:Transcript',
      'h3:Opening and reading', 'p', 'p', 'h3:The anchor holds', 'p', 'gap', 'p', 'p']), JSON.stringify(shape(S)));
  const refs = S.blocks[3].items;
  check('model: scripture references are listed once each with the time first heard', JSON.stringify(refs) === JSON.stringify(['Hebrews 6:19 (10:30 AM)', 'Romans 15:13 (10:30 AM)']), JSON.stringify(refs));
  check('model: sermon quotes are quoted, key points are not repeated beside main points',
    S.blocks[7].items[0] === '"Storms prove that you need an anchor." (10:55 AM)' && !JSON.stringify(S).includes('MUST NOT PRINT') && S.meta[2] === 'Sermon', JSON.stringify(S.blocks[7]));

  const B = models.basic;
  check('model: basic notes print no summary and no empty list headings', JSON.stringify(shape(B)) === JSON.stringify(['h2:Transcript', 'h3:10:30 AM to 10:31 AM', 'p', 'p', 'p', 'gap', 'h3:10:55 AM to 10:56 AM', 'p', 'p']), JSON.stringify(shape(B)));
  check('model: transcript only (no notes stored) has no topic headings', JSON.stringify(shape(models.plain)) === JSON.stringify(['h2:Transcript', 'p', 'p', 'p', 'gap', 'p', 'p']), JSON.stringify(shape(models.plain)));
  check('model: includeNotes false drops the notes and the topic headings', JSON.stringify(shape(models.transcriptOnly)) === JSON.stringify(['h2:Transcript', 'p', 'p', 'p', 'gap', 'p', 'p']), JSON.stringify(shape(models.transcriptOnly)));
  check('model: includeTranscript false keeps only the notes', JSON.stringify(shape(models.notesOnly)) === JSON.stringify(['h2:Summary', 'p', 'p', 'h2:Key points', 'ul', 'h2:Decisions', 'ul', 'h2:Action items', 'ul']), JSON.stringify(shape(models.notesOnly)));
  check('model: timestamps false removes every clock label', models.noTimes.blocks.filter((b) => b.type === 'p').every((b) => b.time === ''));
  check('model: test injection of paragraphs is honoured', models.injected.blocks.some((b) => b.type === 'p' && b.text === 'Injected paragraph.' && b.time === '9:05 AM'));
  check('model: no combination prints an empty heading', [M, S, B, models.plain, models.notesOnly, models.transcriptOnly, models.injected].every((m) => emptyHeadings(m).length === 0),
    JSON.stringify([M, S, B, models.plain, models.notesOnly].map(emptyHeadings)));
  check('model: a recording with no notes and no transcript has no blocks', models.empty.blocks.length === 0);

  // ---------- markdown and text ----------
  const texts = await page.evaluate(async () => {
    const { exportFile } = await import('/js/export/index.js');
    const get = async (id, fmt, opts) => { const r = await exportFile(id, fmt, opts); return { text: await r.blob.text(), filename: r.filename, type: r.blob.type }; };
    return {
      md: await get('rec_meeting', 'md'), txt: await get('rec_meeting', 'txt'), sermonMd: await get('rec_sermon', 'md'), basicTxt: await get('rec_basic', 'txt'),
      empty: await window.msg(() => exportFile('rec_empty', 'md')),
      missing: await window.msg(() => exportFile('rec_nope', 'md')),
      badFormat: await window.msg(() => exportFile('rec_meeting', 'rtf')),
    };
  });
  const md = texts.md.text;
  const inOrder = (s, parts) => parts.reduce((pos, p) => (pos < 0 ? -1 : s.indexOf(p, pos) < 0 ? -1 : s.indexOf(p, pos) + p.length), 0) >= 0;
  check('md: file name and type', texts.md.filename === 'Staff-meeting_2027-01-03.md' && texts.md.type.startsWith('text/markdown'), texts.md.filename + ' ' + texts.md.type);
  check('md: headings, lists, bold time labels and the gap line, in order', inOrder(md, ['# Staff meeting\n', '· 18s · Meeting*', '## Summary\n', '## Key points\n',
    '- The client portal goes live on March fifteenth.', '## Decisions\n', '## Action items\n', '- Update the forecast (Sarah, Friday)\n- Open the account manager role\n', '## Transcript\n',
    '### Launch timeline and budget\n', '**10:30 AM** Good morning everyone', '**10:30 AM** **Speaker 2:** The second topic is the budget.',
    '> *Recording paused from 10:42 AM to 10:55 AM: The microphone was disconnected*', '### Hiring\n', '**10:55 AM** Finally, hiring.']), md);
  check('md: sermon uses a numbered list for main points', inOrder(texts.sermonMd.text, ['## Scripture references\n', '- Hebrews 6:19 (10:30 AM)\n', '## Main points\n',
    '1. Hope is confidence in the character of God.\n2. An anchor only works', '## Notable quotes\n', '- "Storms prove that you need an anchor." (10:55 AM)']) && !texts.sermonMd.text.includes('Key points'), texts.sermonMd.text);
  const txt = texts.txt.text;
  check('txt: plain layout with underlined title, bracketed times, no markdown marks', texts.txt.filename.endsWith('.txt') && inOrder(txt, ['Staff meeting\r\n=============\r\n',
    ' | 18s | Meeting', 'SUMMARY\r\n-------', 'ACTION ITEMS', '  - Update the forecast (Sarah, Friday)', 'TRANSCRIPT', '-- Launch timeline and budget --', '[10:30 AM] Good morning everyone',
    '[10:30 AM] Speaker 2: The second topic', '[Recording paused from 10:42 AM to 10:55 AM: The microphone was disconnected]', '-- Hiring --']) && !/[#*]|\u202f/.test(txt), txt);
  check('txt: basic notes export has no Summary and no empty sections', !/SUMMARY|KEY POINTS|SCRIPTURE|MAIN POINTS/.test(texts.basicTxt.text) && texts.basicTxt.text.includes('-- 10:30 AM to 10:31 AM --'), texts.basicTxt.text);
  check('exportFile: nothing to export is a plain-English UserError', texts.empty.threw && texts.empty.name === 'UserError' && /nothing to export/i.test(texts.empty.message), JSON.stringify(texts.empty));
  check('exportFile: unknown recording and unknown format are UserErrors', texts.missing.name === 'UserError' && texts.badFormat.name === 'UserError', JSON.stringify([texts.missing, texts.badFormat]));

  // A long transcript for the paging checks: 160 paragraphs, about 13,000 words.
  const LONG = (() => {
    const base = new Date(2027, 0, 3, 10, 30).getTime();
    const s = 'We talked through the plan for the coming season and what each person will carry, and we agreed to keep the notes short and clear so that everyone can follow them later. ';
    return Array.from({ length: 160 }, (_, i) => ({ id: 'P' + String(i + 1).padStart(4, '0'), startWall: base + i * 45000, endWall: base + i * 45000 + 40000, text: ('Paragraph ' + (i + 1) + '. ' + s.repeat(3)).trim(), speaker: null }));
  })();

  // ---------- docx ----------
  const docx = await page.evaluate(async (longParas) => {
    const { exportFile } = await import('/js/export/index.js');
    const a = await exportFile('rec_meeting', 'docx');
    const s = await exportFile('rec_sermon', 'docx');
    const l = await exportFile('rec_meeting', 'docx', { _test: { paragraphs: longParas } });
    return { filename: a.filename, type: a.blob.type, b64: await window.b64(a.blob), sermon: await window.b64(s.blob), long: await window.b64(l.blob), global: typeof window.docx };
  }, LONG).catch((e) => ({ error: String(e) }));
  if (docx.error) check('docx: export runs', false, docx.error);
  else {
    const f = save('meeting.docx', docx.b64);
    const fs2 = save('sermon.docx', docx.sermon);
    save('long.docx', docx.long);
    const unz = (file, entry) => run('unzip', ['-p', file, entry]).stdout;
    const xml = unz(f, 'word/document.xml');
    check('docx: file name, mime type and zip signature', docx.filename === 'Staff-meeting_2027-01-03.docx' && /wordprocessingml/.test(docx.type) && readFileSync(f).subarray(0, 2).toString() === 'PK', docx.filename + ' ' + docx.type);
    check('docx: document.xml has real Heading 1 to 3 styles', /<w:pStyle w:val="Heading1"\/>/.test(xml) && /<w:pStyle w:val="Heading2"\/>/.test(xml) && /<w:pStyle w:val="Heading3"\/>/.test(xml), xml.slice(0, 400));
    const plain = xml.replace(/<[^>]+>/g, '\u0001');
    check('docx: document.xml holds the title, headings, list items, transcript and gap text', ['Staff meeting', 'Summary', 'Key points', 'Action items', 'Update the forecast (Sarah, Friday)',
      'Launch timeline and budget', 'Good morning everyone, thanks for joining', '10:30 AM', 'Speaker 2: ', 'Recording paused from 10:42 AM to 10:55 AM: The microphone was disconnected'].every((t) => plain.includes(t.replace(/'/g, '&apos;')) || plain.includes(t)),
      plain.replace(/\u0001+/g, ' | ').slice(0, 900));
    check('docx: bullets use the numbering definitions', /<w:numPr>/.test(xml) && /w:numFmt w:val="bullet"/.test(unz(f, 'word/numbering.xml')) && /w:numFmt w:val="decimal"/.test(unz(f, 'word/numbering.xml')));
    check('docx: sermon main points are a numbered list', (() => { const sx = unz(fs2, 'word/document.xml'); return /<w:numPr>/.test(sx) && sx.includes('Main points') && sx.includes('Hebrews 6:19 (10:30 AM)'); })());
    const footer = run('unzip', ['-l', f]).stdout.match(/word\/footer\d*\.xml/)?.[0];
    const fxml = footer ? unz(f, footer) : '';
    check('docx: footer is "Page X of Y"', /Page /.test(fxml) && /PAGE/.test(fxml) && /NUMPAGES/.test(fxml) && / of /.test(fxml), fxml.slice(0, 500));
    check('docx: document title property is set', /<dc:title>Staff meeting<\/dc:title>/.test(unz(f, 'docProps/core.xml')), unz(f, 'docProps/core.xml').slice(0, 300));
    check('docx: default font is Calibri 11', /Calibri/.test(unz(f, 'word/styles.xml')) && /<w:sz w:val="22"\/>/.test(unz(f, 'word/styles.xml')));
    if (has('soffice') && has('pdftotext')) {
      // Opening it in a real word processor is the strongest check that the file is valid.
      const lo = run('soffice', [`-env:UserInstallation=file://${join(SCRATCH, 'lo-profile')}`, '--headless', '--convert-to', 'pdf', '--outdir', SCRATCH, join(SCRATCH, 'long.docx')], { timeout: 120000 });
      const out = run('pdftotext', ['-layout', join(SCRATCH, 'long.pdf'), '-']).stdout;
      check('docx: LibreOffice opens the long document and pages are numbered "Page N of M"', lo.status === 0 && out.includes('Staff meeting') && out.includes('Paragraph 160.') && /Page 2 of \d+/.test(out), (lo.stderr || '') + out.slice(0, 300));
    } else console.log('ok - docx: LibreOffice render check skipped (soffice or pdftotext not installed)');
  }

  // ---------- pdf ----------
  const pdf = await page.evaluate(async (longParas) => {
    const { exportFile } = await import('/js/export/index.js');
    const t0 = performance.now();
    const short = await exportFile('rec_meeting', 'pdf');
    const long = await exportFile('rec_meeting', 'pdf', { _test: { paragraphs: longParas } });
    const odd = await (await import('/js/export/pdf.js')).pdfSafe('10:42\u202fAM \u201cquoted\u201d caf\u00e9 \u0141\u00f3d\u017a \u2192 \ud83d\ude00');
    return { filename: short.filename, type: short.blob.type, short: await window.b64(short.blob), long: await window.b64(long.blob), ms: Math.round(performance.now() - t0), odd };
  }, LONG).catch((e) => ({ error: String(e) }));
  if (pdf.error) check('pdf: export runs', false, pdf.error);
  else {
    const f = save('meeting.pdf', pdf.short);
    const fl = save('long-transcript.pdf', pdf.long);
    const pages = (file) => (readFileSync(file).toString('latin1').match(/\/Type\s*\/Page(?![s\w])/g) || []).length;
    check('pdf: file name, mime type and %PDF signature', pdf.filename === 'Staff-meeting_2027-01-03.pdf' && pdf.type === 'application/pdf' && readFileSync(f).subarray(0, 5).toString() === '%PDF-', pdf.filename);
    check('pdf: short document is one page (no blank last page), long transcript runs to several', pages(f) === 1 && pages(fl) > 5, `${pages(f)} / ${pages(fl)} pages in ${pdf.ms} ms`);
    const raw = readFileSync(fl).toString('latin1');
    check('pdf: uses the standard Helvetica font with no embedded font file', /\/BaseFont\s*\/Helvetica/.test(raw) && !/\/FontFile/.test(raw));
    check('pdf: characters Helvetica cannot draw are replaced, the rest kept', pdf.odd === '10:42 AM \u201cquoted\u201d caf\u00e9 L\u00f3dz -> ?', JSON.stringify(pdf.odd));
    if (has('pdftotext')) {
      const t = run('pdftotext', ['-layout', f, '-']).stdout;
      check('pdf: text is selectable and in order', inOrder(t, ['Staff meeting', 'Summary', 'Key points', 'Action items', 'Update the forecast (Sarah, Friday)', 'Transcript', 'Launch timeline and budget',
        '10:30 AM', 'Good morning everyone', 'Recording paused from 10:42 AM to 10:55 AM', 'Hiring', 'Page 1 of 1']), t.slice(-500));
      const tl = run('pdftotext', ['-layout', fl, '-']).stdout;
      check('pdf: long transcript keeps every paragraph and numbers its pages', tl.includes('Paragraph 160.') && new RegExp(`Page ${pages(fl)} of ${pages(fl)}`).test(tl), tl.slice(-300));
    } else console.log('ok - pdf: selectable-text check skipped (pdftotext not installed)');
  }

  // ---------- audio ----------
  const segFiles = setup.segB64.map((b, i) => save(`seg-${i}.webm`, b));
  const segSeconds = segFiles.map((f) => decodeAudio(f).seconds);
  const sumSeconds = segSeconds.reduce((a, b) => a + b, 0);
  const audio = await page.evaluate(async () => {
    const { exportAudio } = await import('/js/export/index.js');
    const progress = [];
    const joined = await exportAudio('rec_meeting', { onProgress: (p) => progress.push(p) });
    const zipped = await exportAudio('rec_meeting', { _test: { remux: async () => { throw new Error('forced failure'); } } });
    const single = await exportAudio('rec_single');
    const aac = await exportAudio('rec_aac');
    const pack = async (r) => ({ filename: r.filename, type: r.blob.type, size: r.blob.size, b64: await window.b64(r.blob) });
    return {
      joined: await pack(joined), zipped: await pack(zipped), single: await pack(single), aac: await pack(aac), progress,
      none: await window.msg(() => exportAudio('rec_empty')),
    };
  }).catch((e) => ({ error: String(e) }));
  if (audio.error) check('audio: export runs', false, audio.error);
  else {
    const j = save('joined.webm', audio.joined.b64);
    const dj = decodeAudio(j);
    check('audio: several Opus segments become one .webm', audio.joined.filename === 'Staff-meeting_2027-01-03.webm' && audio.joined.type === 'audio/webm' && codecName(j) === 'opus', `${audio.joined.filename} ${audio.joined.type} ${codecName(j)}`);
    check('audio: joined file is not re-encoded (size close to the sum of the parts)', Math.abs(audio.joined.size - setup.sizes.reduce((a, b) => a + b, 0)) < 4096, `${audio.joined.size} vs ${setup.sizes.reduce((a, b) => a + b, 0)}`);
    check('audio: joined duration is within 5% of the sum of the segments', sumSeconds > 15 && Math.abs(dj.seconds - sumSeconds) / sumSeconds < 0.05 && Math.abs(containerSeconds(j) - sumSeconds) / sumSeconds < 0.05,
      `decoded ${dj.seconds}s, container ${containerSeconds(j)}s, parts ${segSeconds.join('+')}=${sumSeconds}s`);
    check('audio: joined file decodes without errors', dj.status === 0 && dj.errors === '', dj.errors);
    check('audio: progress is reported once per segment', audio.progress.length === 3 && audio.progress[2].fraction === 1 && audio.progress[2].done === 3 && audio.progress[2].total === 3, JSON.stringify(audio.progress));

    const z = save('fallback.zip', audio.zipped.b64);
    const listing = run('unzip', ['-l', z]).stdout;
    check('audio: when joining fails the result is a zip of the parts named by clock time', audio.zipped.filename === 'Staff-meeting_2027-01-03_audio.zip' && audio.zipped.type === 'application/zip'
      && ['part-001_10-30-AM.webm', 'part-002_10-30-AM.webm', 'part-003_10-55-AM.webm'].every((n) => listing.includes(n)), listing);
    const intact = run('unzip', ['-t', z]).status === 0 && run('unzip', ['-p', z, 'part-003_10-55-AM.webm'], { encoding: 'buffer' }).stdout.equals(readFileSync(segFiles[2]));
    check('audio: zipped parts are byte-for-byte the stored segments', intact);

    const s = save('single.webm', audio.single.b64);
    const ds = decodeAudio(s);
    check('audio: a single segment is rewrapped so players can show its length and seek', audio.single.filename === 'Single-part_2027-01-03.webm' && codecName(s) === 'opus'
      && ds.status === 0 && Math.abs(containerSeconds(s) - segSeconds[0]) / segSeconds[0] < 0.05 && Math.abs(audio.single.size - setup.sizes[0]) < 4096,
      `${audio.single.filename}, container ${containerSeconds(s)}s vs ${segSeconds[0]}s, ${audio.single.size} vs ${setup.sizes[0]} bytes`);

    const a = save('joined.m4a', audio.aac.b64);
    const da = decodeAudio(a);
    check('audio: AAC segments (native recorder) become one .m4a', audio.aac.filename === 'Phone-recording_2027-01-03.m4a' && audio.aac.type === 'audio/mp4' && codecName(a) === 'aac', `${audio.aac.filename} ${audio.aac.type} ${codecName(a)}`);
    check('audio: joined .m4a duration within 5% of 18 s and decodes without errors', Math.abs(da.seconds - 18) / 18 < 0.05 && Math.abs(containerSeconds(a) - 18) / 18 < 0.05 && da.status === 0 && da.errors === '', `decoded ${da.seconds}s container ${containerSeconds(a)}s ${da.errors}`);
    check('audio: no stored audio is a plain-English UserError', audio.none.threw && audio.none.name === 'UserError' && /no saved audio/i.test(audio.none.message), JSON.stringify(audio.none));
  }

  // ---------- copy formatted ----------
  await page.bringToFront();
  const copied = await page.evaluate(async () => {
    const { copyFormatted } = await import('/js/export/index.js');
    const { toHtml } = await import('/js/export/html.js');
    window.focus();
    await copyFormatted('rec_meeting');
    const items = await navigator.clipboard.read();
    const types = items[0].types;
    const html = await (await items[0].getType('text/html')).text();
    const text = await (await items[0].getType('text/plain')).text();
    const raw = toHtml({ title: 'A <b> & "c"', meta: ['x'], blocks: [{ type: 'p', text: '<script>alert(1)</script>', time: '9:00 AM', speaker: 'Al' }, { type: 'ol', items: ['one & two'] }] });
    return { types, html, text, raw, empty: await window.msg(() => copyFormatted('rec_empty')) };
  }).catch((e) => ({ error: String(e) }));
  if (copied.error) check('copy: copyFormatted runs', false, copied.error);
  else {
    check('copy: clipboard holds both text/html and text/plain', copied.types.includes('text/html') && copied.types.includes('text/plain'), copied.types);
    check('copy: HTML is semantic (h1 to h3, p, ul, strong time labels)', inOrder(copied.html, ['<h1>Staff meeting</h1>', '<h2>Summary</h2>', '<ul>', '<li>Update the forecast (Sarah, Friday)</li>', '<h2>Transcript</h2>',
      '<h3>Launch timeline and budget</h3>', '<strong>10:30 AM</strong> Good morning everyone', '<strong>Speaker 2:</strong>', '<em>Recording paused from 10:42 AM']), copied.html.slice(0, 700));
    check('copy: plain text version matches the text export', copied.text.startsWith('Staff meeting\n=============') && copied.text.includes('[10:30 AM] Good morning everyone'), copied.text.slice(0, 200));
    check('copy: HTML writer escapes everything and numbers ordered lists', copied.raw.includes('<h1>A &lt;b&gt; &amp; &quot;c&quot;</h1>') && copied.raw.includes('<p><strong>9:00 AM</strong> <strong>Al:</strong> &lt;script&gt;alert(1)&lt;/script&gt;</p>') && copied.raw.includes('<ol><li>one &amp; two</li></ol>'), copied.raw);
    check('copy: nothing to copy is a UserError', copied.empty.threw && copied.empty.name === 'UserError' && /nothing to export/i.test(copied.empty.message), JSON.stringify(copied.empty));
  }

  // ---------- saveBlob on a desktop ----------
  const saved = await page.evaluate(async () => {
    const { saveBlob } = await import('/js/export/index.js');
    const blob = new Blob(['hello'], { type: 'audio/webm;codecs=opus' });
    const out = {};
    window.showSaveFilePicker = async () => { throw new DOMException('The user aborted a request.', 'AbortError'); };
    out.cancelled = await saveBlob(blob, 'a.webm');
    let written = null, options = null;
    window.showSaveFilePicker = async (o) => { options = o; return { createWritable: async () => ({ write: async (b) => { written = await b.text(); }, close: async () => {} }) }; };
    out.saved = await saveBlob(blob, 'a.webm');
    out.written = written; out.options = options;
    return out;
  });
  check('saveBlob: closing the save dialog resolves "cancelled" and does not throw', saved.cancelled === 'cancelled', saved.cancelled);
  check('saveBlob: desktop Chromium writes through the save dialog with a suggested name and type', saved.saved === 'saved' && saved.written === 'hello' && saved.options.suggestedName === 'a.webm'
    && JSON.stringify(saved.options.types) === JSON.stringify([{ description: 'Audio file', accept: { 'audio/webm': ['.webm'] } }]), JSON.stringify(saved));
  const [download, fellBack] = await Promise.all([
    page.waitForEvent('download', { timeout: 10000 }).catch(() => null),
    page.evaluate(async () => {
      const { saveBlob } = await import('/js/export/index.js');
      window.showSaveFilePicker = async () => { throw new DOMException('Must be handling a user gesture to show a file picker.', 'SecurityError'); };
      return saveBlob(new Blob(['fallback body'], { type: 'text/plain' }), 'notes.txt');
    }),
  ]);
  check('saveBlob: when the dialog may not open, it falls back to an ordinary download', fellBack === 'saved' && download?.suggestedFilename() === 'notes.txt'
    && (download ? readFileSync(await download.path()).toString() === 'fallback body' : false), `${fellBack} ${download?.suggestedFilename()}`);

  // ---------- Google Docs (mocked sign-in and Drive) ----------
  const g1 = await page.evaluate(async () => {
    const ex = await import('/js/export/index.js');
    const settings = await import('/js/core/settings.js');
    const out = { availableBefore: ex.googleDocsAvailable() };
    out.noClient = await window.msg(() => ex.exportToGoogleDocs('rec_meeting'));
    out.scriptLoadedEarly = !!window.google;
    await settings.setSetting('googleClientId', 'test-client-id.apps.googleusercontent.com');
    out.availableAfter = ex.googleDocsAvailable();
    window.__gsiMode = 'closed';
    out.closed = await window.msg(() => ex.exportToGoogleDocs('rec_meeting'));
    out.scriptTags = [...document.querySelectorAll('script[src="https://accounts.google.com/gsi/client"]')].length;
    return out;
  });
  check('gdocs: unavailable and a clear UserError while no client id is set', g1.availableBefore === false && g1.noClient.threw && g1.noClient.name === 'UserError' && /client ID in Settings/.test(g1.noClient.message) && !g1.scriptLoadedEarly, JSON.stringify(g1));
  check('gdocs: available once a client id is set', g1.availableAfter === true);
  check('gdocs: Google script is loaded by inserting a script element, on first use', g1.scriptTags === 1, g1.scriptTags);
  check('gdocs: closing the sign-in pop-up is a clear UserError and nothing is uploaded', g1.closed.threw && g1.closed.name === 'UserError' && /sign-in window was closed/.test(g1.closed.message) && drive.requests.length === 0, JSON.stringify(g1.closed));

  const g2 = await page.evaluate(async () => {
    const ex = await import('/js/export/index.js');
    window.__gsiMode = 'ok';
    const first = await ex.exportToGoogleDocs('rec_meeting');
    const second = await ex.exportToGoogleDocs('rec_sermon');
    return { first, second, inits: window.__gsiInits };
  }).catch((e) => ({ error: String(e) }));
  if (g2.error) check('gdocs: upload runs', false, g2.error);
  else {
    const req = drive.requests[0];
    const ct = req?.headers['content-type'] || '';
    const boundary = ct.match(/boundary=(.+)$/)?.[1];
    check('gdocs: token client asked for the drive.file scope with the configured client id', g2.inits.at(-1).client_id === 'test-client-id.apps.googleusercontent.com' && g2.inits.at(-1).scope === 'https://www.googleapis.com/auth/drive.file' && g2.inits.at(-1).hasErrorCallback, JSON.stringify(g2.inits));
    check('gdocs: upload is a multipart/related POST with a Bearer token', req?.method === 'POST' && /^multipart\/related; boundary=/.test(ct) && req.headers.authorization === 'Bearer ya29.test-token'
      && /uploadType=multipart/.test(req.url) && /fields=id,webViewLink/.test(decodeURIComponent(req.url)), JSON.stringify([req?.method, ct, req?.headers.authorization, req?.url]));
    const body = req?.body ? req.body.toString('latin1') : '';
    const parts = boundary ? body.split(`--${boundary}`) : [];
    let meta = null;
    try { meta = JSON.parse(parts[1].split('\r\n\r\n')[1]); } catch { /* checked below */ }
    check('gdocs: part 1 is JSON metadata asking Google to convert to a Google Doc', /Content-Type: application\/json/i.test(parts[1] || '') && meta?.name === 'Staff meeting' && meta?.mimeType === 'application/vnd.google-apps.document', (parts[1] || body.slice(0, 200)));
    const docPart = parts[2] || '';
    check('gdocs: part 2 is the Word file', /Content-Type: application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document/.test(docPart) && docPart.split('\r\n\r\n')[1]?.startsWith('PK') && (parts[3] || '').startsWith('--'), docPart.slice(0, 160));
    check('gdocs: the returned webViewLink is passed back', g2.first.url === 'https://docs.google.com/document/d/doc1/edit?usp=drivesdk' && g2.first.urls.length === 1, JSON.stringify(g2.first));
    check('gdocs: the token is kept in memory and reused (one sign-in for two exports)', g2.inits.length === 2 && drive.requests.length === 2 && g2.second.url.includes('doc2'), `${g2.inits.length} sign-ins, ${drive.requests.length} uploads`);
  }
  drive.failNext = 401;
  const g3 = await page.evaluate(async () => {
    const ex = await import('/js/export/index.js');
    const expired = await window.msg(() => ex.exportToGoogleDocs('rec_meeting'));
    const again = await ex.exportToGoogleDocs('rec_meeting');
    const { splitDocModel } = await import('/js/export/docmodel.js');
    const big = { title: 'Long day', stem: 'Long-day_2027-01-03', meta: ['m'], blocks: [{ type: 'h2', text: 'Transcript' }, ...Array.from({ length: 40 }, (_, i) => (i % 8 === 0 ? { type: 'h3', text: 'Topic ' + i } : { type: 'p', text: 'x'.repeat(60000), time: '', speaker: null }))] };
    const parts = splitDocModel(big, 900000);
    const storage = JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)]);
    return { expired, again, inits: window.__gsiInits.length, storage,
      parts: parts.map((p) => ({ title: p.title, chars: p.blocks.reduce((n, b) => n + (b.text || '').length, 0), first: p.blocks[0].type + ':' + p.blocks[0].text })),
      kept: parts.reduce((n, p) => n + p.blocks.filter((b) => b.type === 'p').length, 0) };
  });
  check('gdocs: an expired sign-in (401) is explained and the next try signs in again', g3.expired.threw && g3.expired.name === 'UserError' && /expired/.test(g3.expired.message) && g3.inits === 3 && /docs\.google\.com/.test(g3.again.url), JSON.stringify(g3.expired) + g3.inits);
  check('gdocs: the access token is not written to web storage', !g3.storage.includes('ya29'));
  check('gdocs: a very long document is split into parts under 900,000 characters with nothing lost', g3.parts.length === 3 && g3.parts.every((p) => p.chars <= 900000) && g3.kept === 35
    && g3.parts[0].title === 'Long day (part 1 of 3)' && g3.parts[1].first.startsWith('h2:Transcript, continued'), JSON.stringify(g3.parts));

  const violations = await page.evaluate(() => window.__csp);
  check('no Content-Security-Policy violations and no page errors during the whole run', violations.length === 0 && pageErrors.length === 0, JSON.stringify([violations, pageErrors]));
  await context.close();

  // ---------- saveBlob on a phone ----------
  const phone = await browser.newContext({ userAgent: 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36' });
  await routeCommon(phone, { requests: [] });
  const pp = await phone.newPage();
  await pp.goto(`${origin}/__export_test.html`);
  const shared = await pp.evaluate(async () => {
    const { saveBlob } = await import('/js/export/index.js');
    const blob = new Blob(['hello'], { type: 'application/pdf' });
    let sharedFile = null;
    navigator.canShare = (d) => !!d?.files?.length;
    navigator.share = async (d) => { sharedFile = { name: d.files[0].name, type: d.files[0].type, size: d.files[0].size }; };
    const ok = await saveBlob(blob, 'notes.pdf');
    navigator.share = async () => { throw new DOMException('Share canceled', 'AbortError'); };
    const cancelled = await saveBlob(blob, 'notes.pdf');
    return { ok, cancelled, sharedFile };
  });
  check('saveBlob: on a phone the file goes to the share sheet', shared.ok === 'shared' && shared.sharedFile?.name === 'notes.pdf' && shared.sharedFile?.type === 'application/pdf' && shared.sharedFile?.size === 5, JSON.stringify(shared));
  check('saveBlob: dismissing the share sheet resolves "cancelled"', shared.cancelled === 'cancelled', shared.cancelled);
  await phone.close();
} catch (err) {
  failed++;
  console.log(`FAIL - spec crashed :: ${err?.stack || err}`);
} finally {
  await browser.close();
  server.server.close();
}

console.log(failed ? `\n${failed} check(s) failed` : '\nall export checks passed');
process.exit(failed ? 1 : 0);
