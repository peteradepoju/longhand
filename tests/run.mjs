// Runs every spec in this folder, one after another, and prints a one-line result for each.
//   npm test                 all specs
//   npm test -- e2e stt      only the named ones
// Specs drive a real Chromium with a fake microphone, so they are run in sequence, never side by side.
// Needs Playwright with Chromium, plus ffmpeg, ffprobe and unzip on the PATH (see README, "Running the tests").
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const wanted = process.argv.slice(2);
const specs = readdirSync(here).filter((f) => f.endsWith('.spec.mjs')).sort()
  .filter((f) => !wanted.length || wanted.includes(f.replace('.spec.mjs', '')));

let failed = 0;
for (const spec of specs) {
  const started = Date.now();
  const res = spawnSync(process.execPath, [join(here, spec)], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const out = `${res.stdout || ''}${res.stderr || ''}`;
  const oks = (out.match(/^ok - /gm) || []).length;
  const fails = out.split('\n').filter((l) => l.startsWith('FAIL - '));
  const skipped = /^skipped - /m.test(out);
  const bad = res.status !== 0 || fails.length > 0;
  if (bad) failed++;
  console.log(`${bad ? 'FAIL' : skipped ? 'skip' : 'ok  '}  ${spec.padEnd(20)} ${String(oks).padStart(3)} checks passed${fails.length ? `, ${fails.length} failed` : ''}  (${Math.round((Date.now() - started) / 1000)} s)`);
  for (const line of fails) console.log(`      ${line}`);
  if (bad && !fails.length) console.log(out.split('\n').slice(-8).map((l) => `      ${l}`).join('\n'));
}
console.log(failed ? `\n${failed} of ${specs.length} spec files failed` : `\nall ${specs.length} spec files passed`);
process.exit(failed ? 1 : 0);
