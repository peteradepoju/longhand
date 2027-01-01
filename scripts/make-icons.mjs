// Draws the Longhand mark (a voice waveform that settles into lines of text) and writes the app icons:
//   www/icons/icon.svg                 browser tab
//   www/icons/icon-192.png, -512.png   home screen and install dialogs
//   www/icons/icon-maskable-512.png    Android adaptive icon: full-bleed, mark inside the safe zone
//   www/icons/apple-touch-icon.png     iPhone home screen (180 px, square, no transparency)
// Usage: node scripts/make-icons.mjs   (needs the preinstalled Playwright Chromium to rasterise)
import { createRequire } from 'node:module';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Playwright is installed globally on the build machine; require finds it there, a bare import does not.
const { chromium } = createRequire(import.meta.url)('playwright');

const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'www', 'icons');
mkdirSync(out, { recursive: true });

const PAPER = '#f6f3ee';
const ACCENT = '#7a1e2e';

// The mark on a 48 unit grid: three waveform bars, then three lines of text.
const MARK = ['M8 20v8', 'M15 13v22', 'M22 18v12', 'M29 16h11', 'M29 24h11', 'M29 32h7'];

/** size of the canvas, corner radius of the background (0 = square), and how much of the canvas the mark spans. */
function svg({ size, radius, span }) {
  const scale = (size * span) / 48;
  const offset = (size - 48 * scale) / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">`
    + `<rect width="${size}" height="${size}" rx="${radius}" fill="${PAPER}"/>`
    + `<g transform="translate(${offset} ${offset}) scale(${scale})" fill="none" stroke="${ACCENT}" stroke-width="3.5" stroke-linecap="round">`
    + MARK.map((d) => `<path d="${d}"/>`).join('')
    + '</g></svg>';
}

writeFileSync(join(out, 'icon.svg'), svg({ size: 48, radius: 11, span: 0.8 }) + '\n');

const targets = [
  { file: 'icon-192.png', size: 192, radius: 44, span: 0.8, transparent: true },
  { file: 'icon-512.png', size: 512, radius: 116, span: 0.8, transparent: true },
  // Launchers crop maskable icons to a circle or squircle; only the middle 80% is guaranteed to show.
  { file: 'icon-maskable-512.png', size: 512, radius: 0, span: 0.58, transparent: false },
  { file: 'apple-touch-icon.png', size: 180, radius: 0, span: 0.74, transparent: false },
];

const browser = await chromium.launch();
try {
  for (const t of targets) {
    const page = await browser.newPage({ viewport: { width: t.size, height: t.size }, deviceScaleFactor: 1 });
    await page.setContent(`<!doctype html><style>html,body{margin:0;background:transparent}svg{display:block}</style>${svg(t)}`);
    await page.screenshot({ path: join(out, t.file), omitBackground: t.transparent, clip: { x: 0, y: 0, width: t.size, height: t.size } });
    await page.close();
    console.log(`icons: wrote ${t.file}`);
  }
} finally {
  await browser.close();
}
