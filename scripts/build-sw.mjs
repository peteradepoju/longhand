// Writes the list of app-shell files and a version into www/sw.js (between the build markers) and into
// www/sw-manifest.json for reference. Run it after changing anything under www/:
//   node scripts/build-sw.mjs
// The version is a hash of the listed files, so it changes exactly when the app changes.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'www');

// Not part of the shell:
//  - sw.js and sw-manifest.json: the worker itself and this script's own output
//  - *.wasm: 15 to 29 MB each, cached by the worker the first time on-device transcription needs one
//  - models/: optional local speech models, far too large
//  - native-recorder.js: only loaded inside the iPhone and Android apps, which do not use a service worker
//  - pdfmake/Times.js: vendored but unused
const EXCLUDE = [
  /^sw\.js$/, /^sw-manifest\.json$/, /\.wasm$/, /^models\//, /^js\/recorder\/native-recorder\.js$/, /^vendor\/pdfmake\/Times\.js$/,
  /(^|\/)\.[^/]+$/, /\.map$/,
];

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else out.push(relative(root, full).split(sep).join('/'));
  }
  return out;
}

const files = walk(root).filter((f) => !EXCLUDE.some((re) => re.test(f)));
if (!files.includes('index.html')) throw new Error('www/index.html is missing');

const hashOf = (list) => {
  const hash = createHash('sha256');
  for (const f of list) { hash.update(f); hash.update(readFileSync(join(root, f))); }
  return hash.digest('hex').slice(0, 12);
};
const version = hashOf(files);
// The .wasm files belong to the speech runtime loaders next to them, so their cache follows those loaders.
const wasmVersion = hashOf(files.filter((f) => f.startsWith('vendor/ort/')));

const swPath = join(root, 'sw.js');
const sw = readFileSync(swPath, 'utf8');
const block = [
  '/* build:start */',
  `const VERSION = '${version}';`,
  `const WASM_VERSION = '${wasmVersion}';`,
  `const FILES = ${JSON.stringify(files)};`,
  '/* build:end */',
].join('\n');
const next = sw.replace(/\/\* build:start \*\/[\s\S]*?\/\* build:end \*\//, () => block);
if (next === sw && !sw.includes(`'${version}'`)) throw new Error('Build markers not found in www/sw.js');
writeFileSync(swPath, next);
writeFileSync(join(root, 'sw-manifest.json'), JSON.stringify({ version, wasmVersion, files }, null, 2) + '\n');

const bytes = files.reduce((n, f) => n + statSync(join(root, f)).size, 0);
console.log(`sw: version ${version}, ${files.length} files, ${(bytes / 1024 / 1024).toFixed(1)} MB in the app shell`);
