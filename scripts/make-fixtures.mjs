// Rebuilds the three audio fixtures the tests play through Chromium's fake microphone:
//
//   tests/fixtures/meeting.wav   the words in meeting.txt, spoken
//   tests/fixtures/sermon.wav    the words in sermon.txt, spoken
//   tests/fixtures/gaps.wav      meeting, then 20 s of silence, then sermon
//
// The .wav files are committed, so this script is only needed when the fixture text changes or the files are
// lost. It needs espeak-ng and ffmpeg on PATH (Debian/Ubuntu: apt-get install -y espeak-ng ffmpeg).
//
// The timings below are load-bearing. Two tests read the clock of gaps.wav:
//   tests/recorder.spec.mjs starts 28 s in, records 50 s, and expects the first segment to be cut in a pause
//     between 10.5 s and 14 s of kept audio. That pause is the long one before the last meeting sentence.
//   tests/e2e.spec.mjs records the first 70 s and expects one skipped stretch that starts 42-50 s in and
//     ends 58-66 s in. That is the silence between the two talks.
//
// e2e.spec.mjs has one more requirement, and it is the tightest of all. The segment that is open when the
// silence starts spans it, and the Groq stand-in answers every segment with three items at fixed fractions
// of its length (4-30 %, 36-62 %, 68-96 %). The test then insists that no item spans the skipped silence, so
// the silence has to begin in one of the two gaps between those items. It currently begins about 65 % of the
// way into that segment, in the 62-68 % gap, with roughly half a second of room on either side. LAST_SENTENCE_PAUSE
// and SILENCE_BETWEEN_TALKS are the two knobs that move it: a longer pause pushes the silence later in the
// segment, a longer silence pulls it earlier. Re-run tests/e2e.spec.mjs after touching either.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), '..', 'tests', 'fixtures');
const SAMPLE_RATE = 16000;                 // what the speech engines want, and a third of the size of 48 kHz
const PAUSE = 0.35;                        // between sentences; espeak-ng adds roughly 0.4 s of its own
const LAST_SENTENCE_PAUSE = 0.35;          // before the last meeting sentence; moves where the silence falls
const SILENCE_BETWEEN_TALKS = 19.25;

const run = (cmd, args) => execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });

function sentences(name) {
  return readFileSync(join(FIXTURES, name), 'utf8')
    .replace(/\n/g, ' ').split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
}

function speak(text, file) {
  run('espeak-ng', ['-v', 'en-us', '-s', '150', '-p', '45', '-a', '180', '-w', file, text]);
}

// parts: { file } or { silence: seconds }
function concat(parts, out) {
  const inputs = [], filters = [];
  parts.forEach((p, i) => {
    if (p.file) {
      inputs.push('-i', p.file);
      filters.push(`[${i}:a]aresample=${SAMPLE_RATE},aformat=sample_fmts=s16:channel_layouts=mono[a${i}]`);
    } else {
      inputs.push('-f', 'lavfi', '-t', String(p.silence), '-i', `anullsrc=r=${SAMPLE_RATE}:cl=mono`);
      filters.push(`[${i}:a]aformat=sample_fmts=s16:channel_layouts=mono[a${i}]`);
    }
  });
  const chain = parts.map((_, i) => `[a${i}]`).join('') + `concat=n=${parts.length}:v=0:a=1[out]`;
  run('ffmpeg', ['-v', 'error', '-y', ...inputs, '-filter_complex', `${filters.join(';')};${chain}`,
    '-map', '[out]', '-c:a', 'pcm_s16le', '-ar', String(SAMPLE_RATE), '-ac', '1', out]);
}

const seconds = (file) =>
  Number(run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file]).toString().trim());

const work = mkdtempSync(join(tmpdir(), 'longhand-fixtures-'));
try {
  // The meeting gets one long pause before its last sentence; everything else gets the short one.
  const build = (textFile, outFile, longPauseBeforeLast) => {
    const lines = sentences(textFile);
    const parts = [];
    lines.forEach((line, i) => {
      const file = join(work, `${outFile}-${i}.wav`);
      speak(line, file);
      parts.push({ file });
      if (i < lines.length - 1) {
        parts.push({ silence: longPauseBeforeLast && i === lines.length - 2 ? LAST_SENTENCE_PAUSE : PAUSE });
      }
    });
    parts.push({ silence: 0.3 });
    const out = join(FIXTURES, outFile);
    concat(parts, out);
    return out;
  };

  const meeting = build('meeting.txt', 'meeting.wav', true);
  const sermon = build('sermon.txt', 'sermon.wav', false);
  concat([{ file: meeting }, { silence: SILENCE_BETWEEN_TALKS }, { file: sermon }], join(FIXTURES, 'gaps.wav'));

  for (const name of ['meeting.wav', 'sermon.wav', 'gaps.wav']) {
    console.log(`${name.padEnd(12)} ${seconds(join(FIXTURES, name)).toFixed(2)} s`);
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
