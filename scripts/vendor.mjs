// Copies browser-ready library files from node_modules into www/vendor so the app
// has no runtime CDN dependency. Run: npm run vendor
import { cpSync, mkdirSync, existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const nm = (...p) => join(root, 'node_modules', ...p);
const out = (...p) => join(root, 'www', 'vendor', ...p);

const files = [
  // on-device speech to text
  [nm('@huggingface/transformers/dist/transformers.min.js'), out('transformers/transformers.min.js')],
  [nm('onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.mjs'), out('ort/ort-wasm-simd-threaded.asyncify.mjs')],
  [nm('onnxruntime-web/dist/ort-wasm-simd-threaded.asyncify.wasm'), out('ort/ort-wasm-simd-threaded.asyncify.wasm')],
  [nm('onnxruntime-web/dist/ort-wasm-simd-threaded.mjs'), out('ort/ort-wasm-simd-threaded.mjs')],
  [nm('onnxruntime-web/dist/ort-wasm-simd-threaded.wasm'), out('ort/ort-wasm-simd-threaded.wasm')],
  [nm('onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.mjs'), out('ort/ort-wasm-simd-threaded.jsep.mjs')],
  [nm('onnxruntime-web/dist/ort-wasm-simd-threaded.jsep.wasm'), out('ort/ort-wasm-simd-threaded.jsep.wasm')],
  // exports
  [nm('docx/dist/index.iife.js'), out('docx/docx.iife.js')],
  [nm('pdfmake/build/pdfmake.min.js'), out('pdfmake/pdfmake.min.js')],
  [nm('pdfmake/build/standard-fonts/Helvetica.js'), out('pdfmake/Helvetica.js')],
  [nm('pdfmake/build/standard-fonts/Times.js'), out('pdfmake/Times.js')],
  [nm('mediabunny/dist/bundles/mediabunny.min.mjs'), out('mediabunny/mediabunny.min.mjs')],
  [nm('fflate/esm/browser.js'), out('fflate/fflate.js')],
];

let total = 0;
for (const [from, to] of files) {
  if (!existsSync(from)) { console.error('MISSING', from); process.exitCode = 1; continue; }
  mkdirSync(dirname(to), { recursive: true });
  cpSync(from, to);
  total += statSync(to).size;
}
console.log(`vendored ${files.length} files, ${(total / 1e6).toFixed(1)} MB -> www/vendor`);
