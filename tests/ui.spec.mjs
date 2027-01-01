// UI spec. Plain Node script: prints one line per check, exits non-zero on any failure.
//   node tests/ui.spec.mjs
// Drives the real app (index.html, real recorder, real stt, notes and export modules) with the fake
// microphone at a phone size and a laptop size, and saves screenshots of every view to docs/screenshots/.
// Cloud calls (Groq transcription, Groq notes) are answered by page.route mocks: those hosts are not
// reachable from the test machine.
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../scripts/serve.mjs';

// Playwright is installed globally on the build machine; a bare ESM import does not look there, require does.
const { chromium } = createRequire(import.meta.url)('playwright');

const here = dirname(fileURLToPath(import.meta.url));
const WAV = join(here, 'fixtures', 'meeting.wav');
const SHOTS = join(here, '..', 'docs', 'screenshots');
mkdirSync(SHOTS, { recursive: true });

const KEY = 'gsk_UITESTSECRETkey12345';
const SIZES = [
  { name: '390', width: 390, height: 844 },
  { name: '1280', width: 1280, height: 800 },
];

let failures = 0;
function check(name, cond, detail = '') {
  if (cond) console.log(`ok - ${name}`);
  else { failures++; console.log(`FAIL - ${name}${detail ? ' :: ' + detail : ''}`); }
}

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': '*' };
const json = (route, status, body) => route.fulfill({ status, headers: { ...CORS, 'content-type': 'application/json' }, body: JSON.stringify(body) });

// A realistic Groq verbose_json answer for one short segment of the meeting fixture.
function groqTranscript() {
  const seg = (id, start, end, text) => ({ id, seek: 0, start, end, text, tokens: [], temperature: 0, avg_logprob: -0.2, compression_ratio: 1.4, no_speech_prob: 0.01 });
  const segments = [
    seg(0, 0.4, 2.2, ' Good morning everyone, thanks for joining the quarterly planning meeting.'),
    seg(1, 2.2, 3.4, " Let's start with the launch timeline."),
    seg(2, 5.8, 7.0, ' The new client portal is scheduled to go live on March fifteenth.'),
    seg(3, 9.4, 10.6, ' Sarah will update the forecast by Friday.'),
  ];
  return { task: 'transcribe', language: 'english', duration: 11, text: segments.map((s) => s.text).join(''), segments, x_groq: { id: 'req_ui_mock' } };
}

// What a notes model would send back: StructuredNotes as a JSON string inside a chat completion.
function groqNotes() {
  const notes = {
    title: 'Quarterly planning meeting',
    summary: 'The team reviewed the launch timeline for the new client portal, which is due to go live on March fifteenth, and agreed who will update the forecast.',
    topics: [{ title: 'Welcome and launch timeline', start_para: 'P0001', end_para: 'P0002' }, { title: 'Forecast', start_para: 'P0003', end_para: 'P0003' }],
    key_points: [{ text: 'The client portal goes live on March fifteenth.', para_ids: ['P0002'] }, { text: 'The meeting opened with the launch timeline.', para_ids: ['P0001'] }],
    decisions: [{ text: 'Keep the March fifteenth launch date.', para_ids: ['P0002'] }],
    action_items: [{ task: 'Update the forecast', owner: 'Sarah', due: 'Friday', para_ids: ['P0003'] }],
    sermon: null,
  };
  return { id: 'chatcmpl_ui_mock', object: 'chat.completion', model: 'llama-3.3-70b-versatile', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(notes) } }], usage: { prompt_tokens: 400, completion_tokens: 200, total_tokens: 600 } };
}

const { server, port } = await startServer(0);
const origin = `http://127.0.0.1:${port}`;
const browser = await chromium.launch({
  args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${WAV}`],
});

async function newContext(size, colorScheme = 'light', extra = {}) {
  const context = await browser.newContext({
    viewport: { width: size.width, height: size.height }, deviceScaleFactor: 2, colorScheme,
    permissions: ['microphone'], acceptDownloads: true, locale: 'en-US', timezoneId: 'America/New_York', ...extra,
  });
  const problems = [];
  const calls = { transcribe: [], models: 0, chat: 0 };
  // Headless Chromium has a save dialog API but nobody to press Save, so exports fall back to a download.
  await context.addInitScript(() => {
    delete window.showSaveFilePicker;
    window.__csp = [];
    document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(`${e.violatedDirective} ${e.blockedURI}`));
  });
  await context.route('https://api.groq.com/**', (route) => {
    const req = route.request();
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS });
    const url = req.url();
    if (url.endsWith('/models')) { calls.models++; return json(route, 200, { object: 'list', data: [{ id: 'whisper-large-v3-turbo' }] }); }
    if (url.endsWith('/audio/transcriptions')) { calls.transcribe.push(req.headers().authorization || ''); return json(route, 200, groqTranscript()); }
    if (url.endsWith('/chat/completions')) { calls.chat++; return json(route, 200, groqNotes()); }
    return json(route, 404, { error: { message: 'not mocked' } });
  });
  const watch = (page) => {
    page.on('console', (m) => { if (m.type() === 'error') problems.push(`console: ${m.text()}`); });
    page.on('pageerror', (e) => problems.push(`pageerror: ${e.message}`));
  };
  return { context, problems, calls, watch };
}

// Full-page shots are taken by making the window as tall as the page, so the phone's bottom bar sits at
// the bottom of the picture instead of floating across the middle of it.
async function shot(page, view, size, { fullPage = false } = {}) {
  const path = join(SHOTS, `${view}-${size.name}.png`);
  // Toasts from an earlier step would sit on top of the view being pictured.
  await page.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
  if (!fullPage) return page.screenshot({ path });
  const height = await page.evaluate(() => document.documentElement.scrollHeight);
  await page.setViewportSize({ width: size.width, height: Math.max(size.height, height) });
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path });
  await page.setViewportSize({ width: size.width, height: size.height });
}
const hashIs = (page, re) => page.waitForFunction((src) => new RegExp(src).test(location.hash), re.source, { timeout: 15000 });
const toSeconds = (t) => t.split(':').reduce((n, part) => n * 60 + Number(part), 0);

async function runSize(size) {
  const tag = `[${size.name}]`;
  const { context, problems, calls, watch } = await newContext(size);
  const page = await context.newPage();
  watch(page);

  // ---------- load and welcome ----------
  await page.goto(`${origin}/`);
  await page.waitForSelector('dialog.dialog-welcome[open]', { timeout: 15000 });
  check(`${tag} app loads and shows the welcome on first run`, await page.locator('.brand-name').innerText() === 'Longhand');
  await shot(page, 'welcome-1', size);
  await page.click('#welcome-next');
  await page.waitForSelector('.dialog-welcome .choices-cards');
  await shot(page, 'welcome-2', size);
  await page.click('#welcome-next');
  await page.waitForFunction(() => document.querySelector('#welcome-next')?.textContent.includes('Start recording'));
  await shot(page, 'welcome-3', size);
  await page.click('#welcome-next');
  await page.waitForSelector('dialog.dialog-welcome', { state: 'detached' });
  check(`${tag} welcome completes in three steps and is remembered`, await page.evaluate(async () => !!(await (await import('/js/core/db.js')).kvGet('ui:welcomed'))));

  // ---------- record ----------
  await page.waitForSelector('#record-btn');
  const placeholder = await page.getAttribute('#rec-title', 'placeholder');
  check(`${tag} record screen: type defaults to Meeting and the title has a dated default`, /^Meeting, \w{3} \d{1,2}, \d{1,2}:\d{2} [AP]M$/.test(placeholder)
    && await page.isChecked('.view-record input[value="meeting"]'), placeholder);
  const box = await page.locator('#record-btn').boundingBox();
  check(`${tag} the Record button is on the first screen without scrolling`, box && box.y + box.height <= size.height - (size.width < 760 ? 64 : 0), JSON.stringify(box));
  await shot(page, 'record-idle', size);
  check(`${tag} no leave-page warning while idle`, await page.evaluate(() => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return !e.defaultPrevented; }));

  await page.click('#record-btn');
  await page.waitForSelector('#timer', { timeout: 15000 });
  const t0 = toSeconds(await page.innerText('#timer'));
  await page.waitForFunction((from) => {
    const [m, s] = document.querySelector('#timer').textContent.split(':').map(Number);
    return m * 60 + s >= from + 3;
  }, t0, { timeout: 15000 });
  check(`${tag} the timer advances from recorder ticks`, true);
  const status = await page.innerText('#live-status');
  check(`${tag} live status is plain and announced`, /^Recording\. Keep this (tab|screen) open\.$/.test(status) && await page.getAttribute('#live-status', 'aria-live') === 'polite', status);
  // The fixture is speech, so over a few seconds the bars must take different heights.
  const heights = new Set();
  for (let i = 0; i < 12; i++) {
    (await page.$$eval('#meter .meter-bar', (els) => els.map((el) => el.style.transform))).forEach((v) => heights.add(v));
    await page.waitForTimeout(120);
  }
  check(`${tag} the level meter moves`, heights.size > 6, `${heights.size} distinct bar heights`);
  check(`${tag} kept audio and size are shown`, /\d\d:\d\d/.test(await page.innerText('#kept-audio')) && /KB|MB/.test(await page.innerText('#kept-size')));
  check(`${tag} leaving the page while recording asks first`, await page.evaluate(() => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented; }));
  check(`${tag} the header shows a live pill while recording`, await page.isVisible('.live-pill'));
  await shot(page, 'record-live', size);

  await page.click('#dim-btn');
  await page.waitForSelector('.dim');
  await shot(page, 'record-dim', size);
  await page.click('.dim');
  check(`${tag} dim screen: one tap does not leave`, await page.isVisible('.dim'));
  await page.click('.dim');
  await page.waitForSelector('.dim', { state: 'detached' });
  check(`${tag} dim screen: two taps return to the recorder`, true);

  // The banner is driven by the recorder's 'interrupted' event. A real interruption (a call, a lost
  // microphone) is covered by the recorder spec; here the event is sent by hand to see the banner.
  await page.evaluate(async () => (await import('/js/recorder/index.js')).getRecorder().emit('interrupted', { reason: 'Another app is using the microphone.' }));
  await page.waitForSelector('.banner:not([hidden])');
  check(`${tag} an interruption shows a banner with the reason and a Resume button`, (await page.innerText('.banner')).includes('Another app is using the microphone.') && await page.isVisible('.banner button'));
  await shot(page, 'record-interrupted', size);
  await page.evaluate(async () => (await import('/js/recorder/index.js')).getRecorder().emit('resumed', {}));
  await page.waitForSelector('.banner', { state: 'hidden' });

  await page.click('#pause-btn');
  await page.waitForFunction(() => document.querySelector('#live-status').textContent.startsWith('Paused'));
  check(`${tag} pause says nothing is being recorded`, (await page.innerText('#pause-btn')).includes('RESUME') || (await page.innerText('#pause-btn')).toLowerCase().includes('resume'));
  await page.click('#pause-btn');
  await page.waitForFunction(() => document.querySelector('#live-status').textContent.startsWith('Recording'));
  await page.waitForTimeout(1500);

  await page.click('#stop-btn');
  await hashIs(page, /^#\/recording\/rec_/);
  await page.waitForSelector('.title-input');
  const title = await page.inputValue('.title-input');
  check(`${tag} Stop lands on the recording, named with the default title`, /^Meeting, \w{3} \d{1,2}, \d{1,2}:\d{2} [AP]M$/.test(title), title);
  const recId = decodeURIComponent((await page.evaluate(() => location.hash)).split('/').pop());
  await page.waitForSelector('#player .player-play');
  await page.waitForSelector('#transcribe-btn');
  await shot(page, 'detail-new', size);

  // Every control on the recording's page must be reachable by scrolling the page itself. The side column was
  // once a sticky box with its own scroll area, which hid Transcribe and Generate notes below the fold.
  const reach = await page.evaluate(async () => {
    const out = { inner: [], unreachable: [] };
    const side = document.querySelector('.detail-side');
    if (side && side.scrollHeight > side.clientHeight + 1 && getComputedStyle(side).overflowY !== 'visible') out.inner.push('.detail-side');
    for (const sel of ['#transcribe-btn', '#notes-btn', '#export-btn']) {
      const el = document.querySelector(sel);
      if (!el) { out.unreachable.push(sel + ' missing'); continue; }
      const top = el.getBoundingClientRect().top + window.scrollY;
      window.scrollTo(0, Math.max(0, top - window.innerHeight / 2));
      await new Promise((r) => requestAnimationFrame(r));
      const box = el.getBoundingClientRect();
      const hit = document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
      if (!(hit && (hit === el || el.contains(hit)))) out.unreachable.push(sel);
    }
    window.scrollTo(0, 0);
    return out;
  });
  check(`${tag} Transcribe, Notes and Export are reached by scrolling the page, with no hidden inner scroll area`, reach.inner.length === 0 && reach.unreachable.length === 0, JSON.stringify(reach));

  // ---------- library ----------
  await page.click('.app-nav a[href="#/library"]');
  await page.waitForSelector('.rec-row');
  const duration = await page.innerText('.rec-row .rec-duration');
  check(`${tag} the Library lists the recording with a duration`, await page.locator('.rec-row').count() === 1 && /^\d+s$|^\d+m$/.test(duration), duration);
  check(`${tag} the Library shows storage used`, /Longhand is using/.test(await page.innerText('#storage-line')));
  await shot(page, 'library', size);
  await page.click('.rec-row .rec-link');
  await hashIs(page, /^#\/recording\/rec_/);
  await page.waitForSelector('#transcribe-btn');

  // ---------- player ----------
  await page.click('#player .player-play');
  await page.waitForFunction(() => document.querySelector('#player .player-play').getAttribute('aria-label') === 'Pause', null, { timeout: 10000 });
  await page.waitForFunction(() => document.querySelector('#player .player-now').textContent !== '00:00', null, { timeout: 10000 });
  check(`${tag} the player plays the stored audio`, true);
  await page.click('#player .player-play');

  // ---------- transcribe in the cloud, key entered inline ----------
  const keyInput = page.locator('#transcribe-panel input[data-setting="key_groq"]');
  check(`${tag} with no key the Transcribe panel offers a password field inline`, await keyInput.count() === 1 && await keyInput.getAttribute('type') === 'password');
  check(`${tag} the cost estimate is shown in words`, /cent/.test(await page.innerText('#stt-estimate')), await page.innerText('#stt-estimate'));
  await keyInput.fill(KEY);
  await page.click('#transcribe-panel [data-action="test-key"]');
  await page.waitForFunction(() => document.querySelector('#transcribe-panel .key-result').textContent.includes('This key works'), null, { timeout: 10000 });
  check(`${tag} Test checks the key against the service`, calls.models === 1);
  await shot(page, 'detail-transcribe-key', size);
  await page.click('#transcribe-btn');
  await page.waitForSelector('#doc-panel .para', { timeout: 20000 });
  await page.waitForFunction(() => document.querySelector('#transcribe-panel .chip')?.textContent === 'Transcribed', null, { timeout: 10000 });
  const paras = await page.$$eval('#doc-panel .para .para-text', (els) => els.map((el) => el.textContent));
  check(`${tag} paragraphs appear after a mocked Groq transcription`, paras.length >= 2 && paras.join(' ').includes('quarterly planning meeting') && paras.join(' ').includes('March fifteenth'), JSON.stringify(paras));
  check(`${tag} the upload carried the key as a bearer token`, calls.transcribe.length >= 1 && calls.transcribe.every((a) => a === `Bearer ${KEY}`));
  check(`${tag} the key is not echoed anywhere on the page`, !(await page.evaluate(() => document.body.innerText)).includes(KEY));
  check(`${tag} each paragraph has a time that plays from there`, await page.locator('#doc-panel button.para-time').count() === paras.length);
  await shot(page, 'detail-transcript', size, { fullPage: true });

  // ---------- notes: basic (no AI) ----------
  await page.click('.app-nav a[href="#/settings"]');
  await page.waitForSelector('select[data-setting="notesBackend"]');
  await page.selectOption('select[data-setting="notesBackend"]', 'basic');
  await page.waitForFunction(() => document.querySelector('#notes-using')?.textContent.includes('Basic formatting'));
  await page.goBack();
  await hashIs(page, /^#\/recording\/rec_/);
  await page.waitForSelector('#notes-btn:not([disabled])');
  check(`${tag} the Notes panel says it will be basic formatting with no AI`, (await page.innerText('#notes-backend')).startsWith('Basic formatting, no AI'));
  await page.click('#notes-btn');
  await page.waitForFunction(() => document.querySelector('#notes-panel .chip')?.textContent === 'Notes ready', null, { timeout: 15000 });
  await page.click('#tab-transcript');
  await page.waitForSelector('#doc-panel .doc-h3');
  const topics = await page.$$eval('#doc-panel .doc-h3', (els) => els.map((el) => el.textContent));
  check(`${tag} basic notes add topic headings with no AI call`, topics.length >= 1 && /\d{1,2}:\d{2}/.test(topics[0]) && calls.chat === 0, JSON.stringify(topics));
  await page.click('#tab-notes');
  check(`${tag} the Notes tab explains what basic notes are`, /Basic notes/.test(await page.innerText('#doc-panel')));

  // ---------- export Markdown ----------
  await page.click('#export-btn');
  await page.waitForSelector('dialog.dialog-menu[open]');
  await shot(page, 'export-menu', size);
  const [download] = await Promise.all([page.waitForEvent('download', { timeout: 15000 }), page.click('#export-md')]);
  const md = readFileSync(await download.path(), 'utf8');
  check(`${tag} Markdown export downloads a file with the transcript text`, download.suggestedFilename().endsWith('.md') && md.includes('quarterly planning meeting') && md.includes(title.split(',')[0]), download.suggestedFilename());
  await page.waitForSelector('.toast-success');
  check(`${tag} a toast confirms the export`, /^Saved .+\.md\.$/.test(await page.innerText('.toast-success .toast-text')));
  await page.waitForSelector('dialog.dialog-menu', { state: 'detached' });

  // A failed export says so inside the menu. A toast on the page would sit behind the open dialog, unseen.
  await page.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));
  await page.evaluate(() => { window.__realWrite = navigator.clipboard.write; navigator.clipboard.write = () => Promise.reject(new DOMException('Write permission denied.', 'NotAllowedError')); document.execCommand = () => false; });
  await page.click('#export-btn');
  await page.waitForSelector('dialog.dialog-menu[open]');
  await page.click('#export-copy');
  await page.waitForFunction(() => document.querySelector('dialog.dialog-menu .menu-note')?.textContent.length > 10 && !document.querySelector('dialog.dialog-menu .menu-item.is-busy'), null, { timeout: 10000 });
  const failed = await page.evaluate(() => {
    const dlg = document.querySelector('dialog.dialog-menu');
    const note = dlg.querySelector('.menu-note');
    const box = note.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + 6, box.top + box.height / 2);
    return { open: dlg.open, text: note.textContent, role: note.getAttribute('role'), seen: !!hit && (hit === note || note.contains(hit)), errorStyle: note.classList.contains('inline-error'),
      enabled: !dlg.querySelector('#export-md').disabled, toastsOutside: [...document.querySelectorAll('.toast')].filter((t) => !dlg.contains(t)).length };
  });
  check(`${tag} a failed export is explained inside the Export menu, which stays open for another try`, failed.open && failed.seen && failed.errorStyle && failed.role === 'status' && failed.enabled && failed.toastsOutside === 0
    && failed.text.length > 10 && !/[!\u2014]/.test(failed.text), JSON.stringify(failed));
  // A toast raised while any dialog is open is put inside it, so it can be seen and pressed.
  const toastInDialog = await page.evaluate(async () => {
    const { toast } = await import('/js/ui/dom.js');
    toast('Checking where this appears.', 'info');
    const el = [...document.querySelectorAll('.toast')].pop();
    const box = el.getBoundingClientRect();
    const hit = document.elementFromPoint(box.left + 20, box.top + box.height / 2);
    return { inDialog: !!el.closest('dialog[open]'), onTop: !!hit && el.contains(hit) };
  });
  check(`${tag} a toast raised while a dialog is open shows on top of it`, toastInDialog.inDialog && toastInDialog.onTop, JSON.stringify(toastInDialog));
  await page.evaluate(() => { navigator.clipboard.write = window.__realWrite; });
  await page.click('dialog.dialog-menu .icon-btn[aria-label="Close"]');
  await page.waitForSelector('dialog.dialog-menu', { state: 'detached' });
  check(`${tag} toasts go back to the page when the dialog closes`, await page.evaluate(() => document.querySelector('.toasts')?.parentNode === document.body));
  await page.evaluate(() => document.querySelectorAll('.toast').forEach((t) => t.remove()));

  // ---------- notes: AI (mocked Groq chat) ----------
  await page.evaluate(async () => (await import('/js/core/settings.js')).setSetting('notesBackend', 'auto'));
  await page.waitForFunction(() => document.querySelector('#notes-backend')?.textContent.startsWith('Written by Groq'));
  await page.click('#notes-btn');
  await page.waitForSelector('#doc-panel .doc-h2', { timeout: 15000 });
  const notesText = await page.innerText('#doc-panel');
  check(`${tag} AI notes (mocked) show a summary, key points and action items`, calls.chat >= 1 && notesText.includes('Summary') && notesText.includes('Update the forecast (Sarah, Friday)'), notesText.slice(0, 200));
  await shot(page, 'detail-notes', size, { fullPage: true });

  // ---------- a very long transcript stays paged ----------
  await page.evaluate(async (id) => {
    const db = await import('/js/core/db.js');
    const rec = await db.getRecording(id);
    const items = Array.from({ length: 450 }, (_, i) => ({ startWall: rec.createdAt + i * 6000, endWall: rec.createdAt + i * 6000 + 3000, text: `Paragraph number ${i + 1} of a long day.`, speaker: null }));
    await db.putTranscriptPart({ recId: id, segIdx: 0, engine: 'cloud', provider: 'groq', model: 'whisper-large-v3-turbo', at: Date.now(), items });
    (await import('/js/core/events.js')).bus.emit('transcript-changed', { recId: id });
  }, recId);
  await page.click('#tab-transcript');
  await page.waitForFunction(() => document.querySelectorAll('#doc-panel .para').length >= 150, null, { timeout: 10000 });
  const firstPage = await page.locator('#doc-panel .para').count();
  check(`${tag} a long transcript is drawn a page at a time`, firstPage <= 200 && await page.isVisible('#show-more'), `${firstPage} paragraphs drawn`);
  await page.click('#show-more');
  check(`${tag} Show more draws the next page`, await page.locator('#doc-panel .para').count() > firstPage);

  // ---------- settings persist across a reload ----------
  await page.click('.app-nav a[href="#/settings"]');
  await page.waitForSelector('select[data-setting="skipSilence"]');
  await page.selectOption('select[data-setting="skipSilence"]', 'always');
  await page.locator('#settings-recording input[value="24000"]').check({ force: true });
  await page.fill('textarea[data-setting="glossary"]', 'Sarah, David, Northfield');
  await page.locator('textarea[data-setting="glossary"]').blur();
  check(`${tag} Settings keeps the key in a password field`, await page.getAttribute('#settings-transcription input[data-setting="key_groq"]', 'type') === 'password');
  await shot(page, 'settings', size, { fullPage: true });
  await page.waitForTimeout(300);
  await page.reload();
  await page.waitForSelector('select[data-setting="skipSilence"]');
  check(`${tag} changed settings persist after a reload`, await page.inputValue('select[data-setting="skipSilence"]') === 'always'
    && await page.isChecked('#settings-recording input[value="24000"]')
    && await page.inputValue('textarea[data-setting="glossary"]') === 'Sarah, David, Northfield'
    && await page.inputValue('#settings-transcription input[data-setting="key_groq"]') === KEY);
  check(`${tag} the welcome does not come back`, await page.locator('dialog.dialog-welcome').count() === 0);

  // ---------- help ----------
  await page.click('.app-nav a[href="#/help"]');
  await page.waitForSelector('#help-consent');
  const help = await page.textContent('.view-help');
  check(`${tag} Help covers install, what stops a recording, keys, privacy and consent`, ['iPhone', 'Android', 'Mac', 'Windows', 'Locking the phone', 'Create API Key', 'stored on this device only', 'tell everyone'].every((s) => help.includes(s)));
  await shot(page, 'help', size, { fullPage: true });

  // ---------- offline: the service worker serves the app shell ----------
  const cached = await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
    for (let i = 0; i < 50; i++) {
      const names = (await caches.keys()).filter((n) => n.startsWith('longhand-shell-'));
      if (names.length && await (await caches.open(names[0])).match(new URL('index.html', location.href).href)) return (await (await caches.open(names[0])).keys()).length;
      await new Promise((r) => setTimeout(r, 200));
    }
    return 0;
  });
  check(`${tag} the service worker caches the app shell`, cached > 40, `${cached} files cached`);
  const wasmCached = await page.evaluate(async () => (await Promise.all((await caches.keys()).map(async (n) => (await (await caches.open(n)).keys()).map((r) => r.url)))).flat().some((u) => u.endsWith('.wasm')));
  check(`${tag} the large .wasm files are not cached up front`, !wasmCached);
  await context.setOffline(true);
  await page.goto(`${origin}/#/library`);
  await page.reload();
  await page.waitForSelector('.rec-row', { timeout: 15000 });
  check(`${tag} the app opens with no connection`, await page.locator('.rec-row').count() === 1);
  await context.setOffline(false);

  // ---------- delete through the in-page dialog ----------
  let nativeDialog = false;
  page.on('dialog', (d) => { nativeDialog = true; d.dismiss(); });
  await page.click('.rec-row .rec-delete');
  await page.waitForSelector('dialog.dialog-confirm[open]');
  await shot(page, 'delete-confirm', size);
  await page.click('dialog.dialog-confirm [data-confirm]');
  await page.waitForSelector('.rec-row', { state: 'detached' });
  await page.waitForSelector('.empty-title');
  check(`${tag} delete goes through the in-page confirm dialog, not confirm()`, !nativeDialog && await page.evaluate(async () => (await (await import('/js/core/db.js')).listRecordings()).length === 0));
  await shot(page, 'library-empty', size);

  // ---------- a crashed recording is recovered and announced ----------
  await page.click('.app-nav a[href="#/"]');
  await page.click('#record-btn');
  await page.waitForSelector('#timer');
  await page.waitForFunction(() => document.querySelector('#timer').textContent >= '00:05', null, { timeout: 15000 });
  const csp = await page.evaluate(() => window.__csp);
  await page.close({ runBeforeUnload: false });           // the tab dies mid-recording
  const page2 = await context.newPage();
  watch(page2);
  await page2.goto(`${origin}/`);
  await page2.waitForSelector('.notice', { timeout: 15000 });
  const notice = await page2.innerText('.notice-text');
  check(`${tag} after a crash a one-line notice says what was saved`, /^A recording was interrupted at \d{1,2}:\d{2} [AP]M\. What was captured is saved\.$/.test(notice), notice);
  await shot(page2, 'record-recovered', size);
  await page2.click('.notice a');
  await page2.waitForSelector('#player .player-play');
  check(`${tag} the recovered recording opens and has audio`, true);
  csp.push(...await page2.evaluate(() => window.__csp));

  check(`${tag} no Content-Security-Policy violations`, csp.length === 0, csp.join(' | '));
  check(`${tag} no console errors`, problems.length === 0, problems.join(' | '));
  await context.close();
}

async function runDark(size) {
  const { context, problems, watch } = await newContext(size, 'dark');
  const page = await context.newPage();
  watch(page);
  await page.goto(`${origin}/`);
  await page.waitForSelector('dialog.dialog-welcome[open]');
  await page.click('#welcome-skip');
  await page.waitForSelector('dialog.dialog-welcome', { state: 'detached' });
  check(`[dark ${size.name}] Skip closes the welcome in one tap, leaving Record one tap away`, await page.isVisible('#record-btn'));
  await shot(page, 'record-idle-dark', size);
  await page.click('#record-btn');
  await page.waitForSelector('#timer');
  await page.waitForFunction(() => document.querySelector('#timer').textContent >= '00:03', null, { timeout: 15000 });
  await shot(page, 'record-live-dark', size);
  await page.click('#stop-btn');
  await hashIs(page, /^#\/recording\/rec_/);
  await page.waitForSelector('#transcribe-btn');
  await shot(page, 'detail-new-dark', size);
  check(`[dark ${size.name}] dark mode runs with no console errors`, problems.length === 0, problems.join(' | '));
  await context.close();
}

// The smallest phones: nothing may spill sideways, and Record must still be on the first screen.
async function runNarrow() {
  const size = { name: '360', width: 360, height: 640 };
  const { context, problems, watch } = await newContext(size);
  const page = await context.newPage();
  watch(page);
  await page.goto(`${origin}/`);
  await page.waitForSelector('dialog.dialog-welcome[open]');
  await page.click('#welcome-skip');
  await page.waitForSelector('dialog.dialog-welcome', { state: 'detached' });
  const box = await page.locator('#record-btn').boundingBox();
  check('[360] the Record button fits on a 360 by 640 screen above the bottom bar', box && box.y + box.height <= 640 - 64, JSON.stringify(box));
  await shot(page, 'record-idle', size);
  const wide = [];
  for (const [path, ready] of [['/', '#record-btn'], ['/library', '.empty-title'], ['/settings', '#settings-storage'], ['/help', '#help-consent']]) {
    await page.evaluate((p) => { location.hash = p; }, path);
    await page.waitForSelector(ready);
    const width = await page.evaluate(() => document.documentElement.scrollWidth);
    if (width > 360) wide.push(`${path}: ${width}px`);
  }
  check('[360] no screen scrolls sideways at 360 px', wide.length === 0, wide.join(', '));
  const small = await page.evaluate(() => [...document.querySelectorAll('.view-help a.btn, .app-nav a, .view-help button')].filter((el) => el.offsetParent && (el.offsetHeight < 44 || el.offsetWidth < 44)).map((el) => el.textContent.trim()));
  check('[360] navigation targets are at least 44 px', small.length === 0, small.join(', '));
  check('[360] no console errors', problems.length === 0, problems.join(' | '));
  await context.close();
}

// ---------- checks added after the review ----------

const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';

/** What a phone is told about locking, in a browser tab and after Add to Home Screen. */
async function runPhoneWording(standalone) {
  const tag = standalone ? '[phone, home screen]' : '[phone, browser]';
  const size = { name: '390', width: 390, height: 844 };
  const { context, problems, watch } = await newContext(size, 'light', { userAgent: IPHONE_UA, hasTouch: true, isMobile: true });
  if (standalone) await context.addInitScript(() => { Object.defineProperty(Navigator.prototype, 'standalone', { get: () => true, configurable: true }); });
  const page = await context.newPage();
  watch(page);
  await page.goto(`${origin}/`);
  await page.waitForSelector('dialog.dialog-welcome[open]');
  await page.click('#welcome-next');
  await page.waitForSelector('.dialog-welcome .choices-cards');
  await page.click('#welcome-next');
  await page.waitForFunction(() => document.querySelector('#welcome-next')?.textContent.includes('Start recording'));
  const tip = await page.innerText('.dialog-welcome .welcome-body');
  await page.click('#welcome-next');
  await page.waitForSelector('dialog.dialog-welcome', { state: 'detached' });
  await page.waitForSelector('#phone-note');
  const note = await page.innerText('#phone-note');
  await page.evaluate(() => { location.hash = '/help'; });
  await page.waitForSelector('#help-consent');
  const help = await page.textContent('.view-help');          // textContent: the small headings are drawn in capitals
  const installStatus = await page.textContent('#help-install');
  // "Installed" must never be the word for the phone app: on a phone the web version can be installed too.
  const confusing = /installed (iPhone|Android|phone)? ?app|the installed app/i;
  check(`${tag} the Record screen says the web version pauses when the phone locks, and does not call the phone app "the installed app"`,
    /pauses recording/.test(note) && /separate Longhand phone app/.test(note) && !confusing.test(note) && !/[!\u2014]/.test(note), note);
  check(`${tag} the welcome tip says the same`, /pauses when the phone locks/.test(tip) && /separate Longhand/.test(tip) && !confusing.test(tip), tip);
  check(`${tag} Help says the same`, !confusing.test(help) && help.includes('Longhand added to the home screen') && help.includes('Locking the phone'), help.match(confusing)?.[0] || '');
  if (standalone) {
    check(`${tag} from the home screen, nothing suggests that being installed keeps recording going`, /still the web version/.test(note) && /still the web version/.test(tip)
      && !/In a phone browser/.test(note + tip) && /This is the web version/.test(installStatus) && !/Longhand is installed on this device/.test(tip + installStatus), JSON.stringify([note, tip]));
  } else {
    check(`${tag} in a browser tab, it says that adding to the home screen does not change this`, /home screen does not change that/.test(note) && /home screen does not change that/.test(tip), JSON.stringify([note, tip]));
  }
  check(`${tag} no console errors`, problems.length === 0, problems.join(' | '));
  await context.close();
}

/** "Forget keys when the app closes" switched on and off again, and a recording that is live in another window. */
async function runKeysAndGuards() {
  const size = SIZES[1];
  const { context, problems, watch } = await newContext(size);
  const page = await context.newPage();
  watch(page);
  await page.goto(`${origin}/`);
  await page.waitForSelector('dialog.dialog-welcome[open]');
  await page.click('#welcome-skip');
  await page.waitForSelector('#record-btn');
  const keys = await page.evaluate(async () => {
    const { setSetting, getSetting } = await import('/js/core/settings.js');
    const { kvGet } = await import('/js/core/db.js');
    const out = {};
    await setSetting('key_groq', 'gsk_first');
    await setSetting('keysSessionOnly', true);
    out.memoryOnly = getSetting('key_groq') === 'gsk_first' && (await kvGet('setting:key_groq')) === undefined;
    await setSetting('key_openai', 'sk_typed_while_on');
    await setSetting('keysSessionOnly', false);
    out.keptAfterOff = getSetting('key_groq') === 'gsk_first' && getSetting('key_openai') === 'sk_typed_while_on';
    out.storedAfterOff = (await kvGet('setting:key_groq')) === 'gsk_first' && (await kvGet('setting:key_openai')) === 'sk_typed_while_on';
    await setSetting('key_groq', 'gsk_replaced');
    out.replaced = getSetting('key_groq');
    await setSetting('key_openai', '');
    out.removed = getSetting('key_openai');
    return out;
  });
  check('[keys] session-only keys stay in memory and out of storage', keys.memoryOnly, JSON.stringify(keys));
  check('[keys] switching session-only off writes the keys back to storage', keys.keptAfterOff && keys.storedAfterOff, JSON.stringify(keys));
  check('[keys] a key replaced or removed afterwards takes effect at once', keys.replaced === 'gsk_replaced' && keys.removed === '', JSON.stringify(keys));
  await page.reload();
  await page.waitForSelector('#record-btn');
  const afterReload = await page.evaluate(async () => { const { getSetting } = await import('/js/core/settings.js'); return [getSetting('key_groq'), getSetting('key_openai'), getSetting('keysSessionOnly')]; });
  check('[keys] and it is still so after a reload', afterReload[0] === 'gsk_replaced' && afterReload[1] === '' && afterReload[2] === false, JSON.stringify(afterReload));

  // A recording that another window is still writing must not offer Delete here.
  await page.click('#record-btn');
  await page.waitForSelector('#timer');
  await page.waitForFunction(() => document.querySelector('#timer').textContent >= '00:02', null, { timeout: 15000 });
  await page.click('#stop-btn');
  await hashIs(page, /^#\/recording\/rec_/);
  const id = decodeURIComponent((await page.evaluate(() => location.hash)).split('/').pop());
  await page.evaluate(async (recId) => { await (await import('/js/core/db.js')).patchRecording(recId, { status: 'recording', heartbeatAt: Date.now() }); }, id);
  await page.click('.app-nav a[href="#/library"]');
  await page.waitForSelector('.rec-row');
  const row = await page.evaluate(() => ({ chips: [...document.querySelectorAll('.rec-row .chip')].map((c) => c.textContent), del: document.querySelectorAll('.rec-row .rec-delete').length }));
  check('[library] a recording that is live in another window is labelled and cannot be deleted from here', row.chips.includes('Recording in another window') && row.del === 0, JSON.stringify(row));
  await page.evaluate(async (recId) => { await (await import('/js/core/db.js')).patchRecording(recId, { status: 'recording', heartbeatAt: Date.now() - 10 * 60 * 1000 }); }, id);
  await page.evaluate(() => { location.hash = '/'; });
  await page.waitForSelector('#record-btn');
  await page.click('.app-nav a[href="#/library"]');
  await page.waitForSelector('.rec-row');
  check('[library] once its heartbeat is old, Delete is offered again', await page.locator('.rec-row .rec-delete').count() === 1);

  const small = await page.evaluate(() => { location.hash = '/settings'; return new Promise((r) => setTimeout(r, 600)); })
    .then(() => page.evaluate(() => [...document.querySelectorAll('.link-btn, .live-pill')].filter((el) => el.offsetParent && el.offsetHeight < 44).map((el) => el.textContent.trim())));
  check('[touch] text buttons are at least 44 px tall', small.length === 0, small.join(', '));
  check('[keys] no console errors', problems.length === 0, problems.join(' | '));
  await context.close();
}

/**
 * A new version is published while the app is open. The open page must keep working from the files it
 * started with (screens it has not opened yet included), be told once, and move over only on Reload.
 */
async function runUpdate() {
  const www = join(here, '..', 'www');
  const overrides = new Map();
  const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.png': 'image/png', '.svg': 'image/svg+xml', '.wasm': 'application/wasm' };
  const overlay = createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p.endsWith('/')) p += 'index.html';
    const file = normalize(join(www, p));
    const type = types[extname(p)] || 'application/octet-stream';
    if (overrides.has(p)) { res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' }); res.end(overrides.get(p)); return; }
    if (!file.startsWith(www) || !existsSync(file) || !statSync(file).isFile()) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'content-type': type, 'cache-control': 'no-cache' });
    res.end(readFileSync(file));
  });
  await new Promise((r) => overlay.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${overlay.address().port}`;
  const { context, problems, watch } = await newContext(SIZES[1]);
  const page = await context.newPage();
  watch(page);
  const sw = () => page.evaluate(async () => {
    const r = await navigator.serviceWorker.getRegistration();
    return { waiting: !!r?.waiting, controlled: !!navigator.serviceWorker.controller, shells: (await caches.keys()).filter((k) => k.startsWith('longhand-shell-')).sort() };
  });
  const toasts = () => page.locator('.toast-text').allInnerTexts();
  // waitForFunction does not wait for a promise, and these questions are all asynchronous.
  const until = async (fn, ms = 60000) => {
    for (const end = Date.now() + ms; Date.now() < end;) {
      if (await page.evaluate(fn).catch(() => false)) return;       // a reload in progress throws; ask again
      await page.waitForTimeout(200);
    }
    throw new Error(`timed out waiting for ${fn}`);
  };
  const read = (rel) => readFileSync(join(www, rel), 'utf8');
  const publish = (version, files) => {
    for (const [rel, body] of Object.entries(files)) overrides.set('/' + rel, body);
    overrides.set('/sw.js', read('sw.js').replace(/const VERSION = '[^']+'/, `const VERSION = '${version}'`));
  };
  try {
    await page.goto(`${base}/`);
    await page.waitForSelector('dialog.dialog-welcome[open]');
    await page.click('#welcome-skip');
    await until(async () => (await navigator.serviceWorker.getRegistration())?.active?.state === 'activated' && !!navigator.serviceWorker.controller);
    const first = await sw();
    check('[update] the first install takes charge without a reload and without a message', first.controlled && first.shells.length === 1 && (await toasts()).length === 0, JSON.stringify(first));
    await page.reload();
    await page.waitForSelector('#record-btn');

    // Version 2: an ordinary refactor. dom.js gains an export and the Settings screen starts to use it.
    publish('v2v2v2v2v2v2', {
      'js/ui/dom.js': read('js/ui/dom.js') + '\nexport const newHelper = () => 2;\n',
      'js/ui/settings-view.js': read('js/ui/settings-view.js') + "\nimport { newHelper } from './dom.js';\nnewHelper();\n",
    });
    await page.evaluate(async () => { await (await navigator.serviceWorker.getRegistration()).update(); });
    await until(async () => !!(await navigator.serviceWorker.getRegistration())?.waiting);
    await page.waitForSelector('.toast');
    const waiting = await sw();
    const offered = await toasts();
    check('[update] a new version waits instead of taking over an open window', waiting.waiting && waiting.shells.length === 2 && waiting.shells.includes('longhand-shell-v2v2v2v2v2v2'), JSON.stringify(waiting));
    check('[update] the person is told once, with a Reload button', offered.length === 1 && offered[0] === 'A new version of Longhand is ready.' && await page.locator('.toast .toast-action').innerText() === 'Reload', JSON.stringify(offered));
    // The open page started on version 1. A screen it has not opened yet must come from version 1 too.
    await page.click('.app-nav a[href="#/settings"]');
    await page.waitForSelector('select[data-setting="skipSilence"]', { timeout: 10000 });
    const mixed = await page.evaluate(async () => typeof (await import('/js/ui/dom.js')).newHelper);
    check('[update] a screen opened for the first time after the update still loads, from the version the page started with', mixed === 'undefined' && await page.isVisible('#settings-storage'), `newHelper in the open page: ${mixed}`);

    const loaded = page.waitForEvent('load', { timeout: 30000 });
    await page.click('.toast .toast-action');
    await loaded;
    await page.waitForSelector('select[data-setting="skipSilence"]', { timeout: 15000 });
    await until(async () => (await caches.keys()).filter((k) => k.startsWith('longhand-shell-')).length === 1);
    const moved = await sw();
    const now = await page.evaluate(async () => typeof (await import('/js/ui/dom.js')).newHelper);
    check('[update] Reload moves the window to the new version, whole', moved.shells.length === 1 && moved.shells[0] === 'longhand-shell-v2v2v2v2v2v2' && !moved.waiting && now === 'function' && (await toasts()).length === 0, JSON.stringify([moved, now]));

    // Version 3 arrives in the middle of a recording.
    await page.click('.app-nav a[href="#/"]');
    await page.click('#record-btn');
    await page.waitForSelector('#timer');
    publish('v3v3v3v3v3v3', {
      'js/ui/dom.js': read('js/ui/dom.js') + '\nexport const newHelper = () => 2;\nexport const newer = () => 3;\n',
      'js/ui/detail-view.js': read('js/ui/detail-view.js') + "\nimport { newer } from './dom.js';\nnewer();\n",
    });
    await page.evaluate(async () => { await (await navigator.serviceWorker.getRegistration()).update(); });
    await until(async () => !!(await navigator.serviceWorker.getRegistration())?.waiting);
    await page.waitForTimeout(2500);
    const during = await sw();
    check('[update] nothing is swapped or announced while a recording is running', during.waiting && during.shells.length === 2 && (await toasts()).length === 0
      && await page.evaluate(() => document.querySelector('#live-status')?.textContent.startsWith('Recording')), JSON.stringify([during, await toasts()]));
    // Pressing Reload somewhere while this window records must not swap the worker either.
    const refused = await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.getRegistration();
      const channel = new MessageChannel();
      const answer = new Promise((r) => { channel.port1.onmessage = (e) => r(e.data); });
      reg.waiting.postMessage({ type: 'longhand:activate' }, [channel.port2]);
      return answer;
    });
    check('[update] the worker refuses to take over while a window is recording', refused?.activated === false && (await sw()).waiting, JSON.stringify(refused));
    await page.click('#stop-btn');
    await hashIs(page, /^#\/recording\/rec_/);
    await page.waitForSelector('#transcribe-btn', { timeout: 15000 });
    await page.waitForSelector('.toast-action');
    const after = await toasts();
    check('[update] after Stop the recording opens (old screen, old files) and the update is offered', after.includes('A new version of Longhand is ready.') && (await sw()).waiting, JSON.stringify(after));
    check('[update] no console errors', problems.length === 0, problems.join(' | '));
  } finally {
    await context.close();
    overlay.close();
  }
}

try {
  // REVIEW_ONLY=1 runs just the checks added after the review (quicker while working on one of them).
  if (!process.env.REVIEW_ONLY) {
    await runNarrow();
    for (const size of SIZES) await runSize(size);
    for (const size of SIZES) await runDark(size);
  }
  await runPhoneWording(false);
  await runPhoneWording(true);
  await runKeysAndGuards();
  await runUpdate();
} catch (err) {
  failures++;
  console.log(`FAIL - spec aborted :: ${err?.stack || err}`);
} finally {
  await browser.close();
  server.close();
}

console.log(failures ? `\n${failures} check(s) failed` : '\nall UI checks passed');
process.exit(failures ? 1 : 0);
