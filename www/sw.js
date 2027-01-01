// Longhand service worker: keeps the app shell on the device so the recorder opens with no connection.
//
// Rules this file follows (see CONTRACT.md, "PWA"):
//  - Only same-origin GET requests are ever answered or cached. Uploads to transcription and AI services,
//    Google sign-in and model downloads from Hugging Face are cross-origin and pass straight through.
//  - The shell is cached as one versioned set at install, and a running page is only ever answered from the
//    set it started with. Files are never refreshed one at a time: a page that loaded yesterday's app.js and
//    then lazily imports today's settings screen breaks on the first renamed export.
//  - The large speech-runtime .wasm files (15 to 29 MB each) are not part of the shell. They are kept the
//    first time on-device transcription actually asks for one.
//  - The first install takes charge at once. After that a new version waits: it takes over when every
//    Longhand window has been closed, or when the person presses Reload on the "new version" message, and
//    then only if no open window is recording (the worker asks every window first).
//
// The block below is rewritten by scripts/build-sw.mjs. The list is embedded here (not fetched from a
// separate file) because browsers only notice an update when the bytes of this file change.

/* build:start */
const VERSION = 'a38019b21e25';
const WASM_VERSION = 'a9a456c7a2f5';
const FILES = ["css/app.css","icons/apple-touch-icon.png","icons/icon-192.png","icons/icon-512.png","icons/icon-maskable-512.png","icons/icon.svg","index.html","js/app.js","js/core/db.js","js/core/events.js","js/core/platform.js","js/core/settings.js","js/core/util.js","js/export/audio.js","js/export/docmodel.js","js/export/docx.js","js/export/gdocs.js","js/export/html.js","js/export/index.js","js/export/pdf.js","js/export/save.js","js/export/text.js","js/notes/backends.js","js/notes/basic.js","js/notes/index.js","js/notes/llm.js","js/notes/mapreduce.js","js/notes/prompts.js","js/notes/scripture.js","js/notes/validate.js","js/recorder/audio-graph.js","js/recorder/index.js","js/recorder/keep-alive.js","js/recorder/new-recording.js","js/recorder/recovery.js","js/recorder/segment-writer.js","js/recorder/vad-worklet.js","js/recorder/watchdog.js","js/recorder/web-recorder.js","js/stt/cloud.js","js/stt/device-worker.js","js/stt/device.js","js/stt/index.js","js/stt/paragraphs.js","js/stt/pcm.js","js/stt/text.js","js/ui/detail-view.js","js/ui/dim.js","js/ui/document-view.js","js/ui/dom.js","js/ui/export-menu.js","js/ui/format.js","js/ui/help-view.js","js/ui/icons.js","js/ui/jobs.js","js/ui/key-field.js","js/ui/library-view.js","js/ui/notes-panel.js","js/ui/player.js","js/ui/pwa.js","js/ui/record-view.js","js/ui/router.js","js/ui/settings-view.js","js/ui/transcribe-panel.js","js/ui/welcome.js","manifest.webmanifest","vendor/docx/docx.iife.js","vendor/fflate/fflate.js","vendor/mediabunny/mediabunny.min.mjs","vendor/ort/ort-wasm-simd-threaded.asyncify.mjs","vendor/ort/ort-wasm-simd-threaded.jsep.mjs","vendor/ort/ort-wasm-simd-threaded.mjs","vendor/pdfmake/Helvetica.js","vendor/pdfmake/pdfmake.min.js","vendor/transformers/transformers.min.js"];
/* build:end */

const SHELL_CACHE = `longhand-shell-${VERSION}`;
const WASM_CACHE = `longhand-wasm-${WASM_VERSION}`;
const SCOPE = new URL(self.registration.scope);
const SHELL = new Set(FILES);
const urlFor = (rel) => new URL(rel, SCOPE).href;

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    // 'reload' skips the HTTP cache so a new version is never assembled from old files. All or nothing:
    // if one file fails the install fails and the previous version stays in charge.
    await Promise.all(FILES.map(async (rel) => {
      const res = await fetch(new Request(urlFor(rel), { cache: 'reload' }));
      if (!res.ok) throw new Error(`Could not cache ${rel}: ${res.status}`);
      await cache.put(urlFor(rel), res);
    }));
    // Nothing older is running on a first install, so there is nothing to mix with. An update waits.
    if (!self.registration.active) await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      const ours = name.startsWith('longhand-shell-') || name.startsWith('longhand-wasm-');
      if (ours && name !== SHELL_CACHE && name !== WASM_CACHE) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});

/** Ask every open window whether it is recording. A window that does not answer in time is taken as idle. */
async function anyWindowRecording() {
  const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  const answers = await Promise.all(windows.map((client) => new Promise((resolve) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => resolve(false), 1500);
    channel.port1.onmessage = (e) => { clearTimeout(timer); resolve(!!e.data?.recording); };
    try { client.postMessage({ type: 'longhand:are-you-recording' }, [channel.port2]); } catch { clearTimeout(timer); resolve(false); }
  })));
  return answers.some(Boolean);
}

self.addEventListener('message', (event) => {
  // Sent by a window when the person presses Reload on the "new version" message. That window reloads as
  // soon as this worker takes over; the answer tells it when another window's recording is in the way.
  if (event.data?.type !== 'longhand:activate') return;
  event.waitUntil((async () => {
    const recording = await anyWindowRecording();
    if (!recording) await self.skipWaiting();
    event.ports[0]?.postMessage({ activated: !recording });
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;                            // never touch uploads
  const url = new URL(req.url);
  if (url.origin !== SCOPE.origin) return;                     // never touch other sites
  if (!url.pathname.startsWith(SCOPE.pathname)) return;
  if (req.headers.has('range')) return;
  const rel = url.pathname.slice(SCOPE.pathname.length);
  if (rel.startsWith('models/')) return;                       // optional local speech models: the model loader caches those itself

  if (req.mode === 'navigate') {
    event.respondWith(rel === '' || rel === 'index.html' ? fromShell(event, 'index.html') : navigateOnline(req));
  } else if (SHELL.has(rel)) {
    event.respondWith(fromShell(event, rel));
  } else if (rel.startsWith('vendor/') && rel.endsWith('.wasm')) {
    event.respondWith(wasmOnFirstUse(req));
  }
  // Anything else on our origin goes to the network untouched.
});

/**
 * The copy from this version's set. It is not refreshed here: newer files arrive together, as the next
 * version's set, when the browser notices that this file (sw.js) changed. The network is only used if the
 * browser has thrown the cached copy away.
 */
async function fromShell(event, rel) {
  const cache = await caches.open(SHELL_CACHE);
  const key = urlFor(rel);
  const cached = await cache.match(key);
  if (cached) return cached;
  const res = await fetch(new Request(key, { cache: 'no-cache' }));
  if (res.ok && res.status === 200) event.waitUntil(cache.put(key, res.clone()).catch(() => {}));
  return res;
}

/** A page address we do not know: try the network, and offline fall back to the app itself. */
async function navigateOnline(req) {
  try { return await fetch(req); } catch {
    const cached = await (await caches.open(SHELL_CACHE)).match(urlFor('index.html'));
    return cached || Response.error();
  }
}

async function wasmOnFirstUse(req) {
  const cache = await caches.open(WASM_CACHE);
  const cached = await cache.match(req.url);
  if (cached) return cached;
  const res = await fetch(req);
  if (res.ok && res.status === 200) cache.put(req.url, res.clone()).catch(() => {});   // a full disk must not break the download
  return res;
}
