// Draws the iPhone and Android app icons from www/icons/icon.svg, which is Longhand's own mark.
//
// Without this, both projects keep the placeholder icon that the Capacitor tools put there when the projects
// were created, which is Capacitor's own logo. Run "npm run icons" after changing the mark.
//
// Android wants an adaptive icon: a background and a foreground on a canvas of 108 units, where only the
// middle 72 are certain to be visible, because every phone maker crops it to its own shape. The mark is wide
// and short and already has room around it inside its own square, so drawing that square at 86 units puts the
// far corners of the mark 35 units from the centre, just inside the 36 the crop guarantees. Drawing it at the
// full 72 would obey the rule too, but the mark would come out noticeably smaller than it should.
// Older phones use the plain square and round files instead, which carry their own background.
// Apple wants one square 1024 image with no transparency and no rounded corners; iOS rounds it itself.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = readFileSync(join(root, 'www/icons/icon.svg'), 'utf8');

const CREAM = '#f6f3ee';
// The mark without its own background, so it can sit on Android's separate background layer.
const glyph = source.replace(/<rect[^>]*\/>/, '');
// Everything the mark is drawn on, for the files that carry their own background.
const square = source;

const ANDROID = join(root, 'android/app/src/main/res');
const DENSITIES = [['mdpi', 1], ['hdpi', 1.5], ['xhdpi', 2], ['xxhdpi', 3], ['xxxhdpi', 4]];

const render = (svg, size) => sharp(Buffer.from(svg)).resize(size, size).png().toBuffer();

/** The mark on a transparent canvas, drawn small enough to survive any crop the phone applies. */
async function foreground(size) {
  const inner = Math.round(size * 86 / 108);
  const mark = await render(glyph, inner);
  return sharp({ create: { width: size, height: size, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([{ input: mark, top: Math.round((size - inner) / 2), left: Math.round((size - inner) / 2) }])
    .png().toBuffer();
}

/** The mark on a cream circle, for phones that ask for a round icon. */
async function round(size) {
  const mark = await render(glyph, size);
  const circle = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}"><circle cx="${size / 2}" cy="${size / 2}" r="${size / 2}" fill="${CREAM}"/></svg>`);
  return sharp(circle).composite([{ input: mark }]).png().toBuffer();
}

for (const [density, scale] of DENSITIES) {
  const dir = join(ANDROID, `mipmap-${density}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'ic_launcher.png'), await render(square, Math.round(48 * scale)));
  writeFileSync(join(dir, 'ic_launcher_round.png'), await round(Math.round(48 * scale)));
  writeFileSync(join(dir, 'ic_launcher_foreground.png'), await foreground(Math.round(108 * scale)));
}

writeFileSync(join(ANDROID, 'values/ic_launcher_background.xml'),
  '<?xml version="1.0" encoding="utf-8"?>\n<resources>\n    <color name="ic_launcher_background">' + CREAM + '</color>\n</resources>\n');

// Apple rejects an icon with any see-through pixel, so the mark goes on a filled square with square corners.
const flat = square.replace(/rx="[\d.]+"/, 'rx="0"');
writeFileSync(join(root, 'ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png'),
  await sharp(Buffer.from(flat)).resize(1024, 1024).flatten({ background: CREAM }).png().toBuffer());

console.log('icons: wrote 15 Android files and 1 iPhone file from www/icons/icon.svg');
