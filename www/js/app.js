// App startup: settings, crash recovery, the page shell (header, navigation, notices), then the router.
import { loadSettings } from './core/settings.js';
import { kvGet } from './core/db.js';
import { isNative } from './core/platform.js';
import { formatDuration } from './core/util.js';
import { getRecorder } from './recorder/index.js';
import { h, append, clear, button, toast, toastError } from './ui/dom.js';
import { icon, brandMark } from './ui/icons.js';
import { startRouter, currentPath, navigate } from './ui/router.js';
import { registerServiceWorker } from './ui/pwa.js';
import { clock } from './ui/format.js';
import { recordView } from './ui/record-view.js';
import { libraryView } from './ui/library-view.js';

const NAV = [
  { name: 'record', href: '#/', label: 'Record', iconName: 'mic' },
  { name: 'library', href: '#/library', label: 'Library', iconName: 'library' },
  { name: 'settings', href: '#/settings', label: 'Settings', iconName: 'settings' },
  { name: 'help', href: '#/help', label: 'Help', iconName: 'help' },
];

// Record and Library are needed straight away. The other screens load when first opened.
const ROUTES = [
  { name: 'record', pattern: /^\/$/, load: () => recordView },
  { name: 'library', pattern: /^\/library$/, load: () => libraryView },
  { name: 'library', pattern: /^\/recording\/([^/]+)$/, load: async () => (await import('./ui/detail-view.js')).detailView },
  { name: 'settings', pattern: /^\/settings$/, load: async () => (await import('./ui/settings-view.js')).settingsView },
  { name: 'help', pattern: /^\/help$/, load: async () => (await import('./ui/help-view.js')).helpView },
];

function buildHeader(recorder) {
  const header = document.getElementById('app-header');
  const links = new Map();
  // Shown on every screen while a recording is live, so it is never out of sight or out of reach.
  const liveTime = h('span', { class: 'live-pill-time', text: '00:00' });
  const livePill = h('a', { class: 'live-pill', href: '#/', hidden: true, 'aria-label': 'Recording in progress. Go to the recorder.' },
    h('span', { class: 'live-dot', 'aria-hidden': 'true' }), liveTime);

  append(clear(header), [
    h('a', { class: 'brand', href: '#/', 'aria-label': 'Longhand, home' }, brandMark(26), h('span', { class: 'brand-name', text: 'Longhand' })),
    livePill,
    h('nav', { class: 'app-nav', 'aria-label': 'Main' }, NAV.map((n) => {
      const a = h('a', { class: 'nav-link', href: n.href }, icon(n.iconName, 22), h('span', { text: n.label }));
      links.set(n.name, a);
      return a;
    })),
  ]);

  const syncLive = () => {
    livePill.hidden = recorder.state === 'idle';
    livePill.classList.toggle('is-paused', recorder.state === 'paused' || recorder.state === 'interrupted');
    // Phones show the navigation as a bottom bar; the body class lets the layout leave room for the pill.
    document.body.classList.toggle('is-recording', recorder.state !== 'idle');
  };
  recorder.on('state', syncLive);
  recorder.on('tick', ({ elapsedMs }) => { liveTime.textContent = formatDuration(elapsedMs); });
  syncLive();

  return (name) => {
    for (const [key, a] of links) {
      if (key === name) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    }
  };
}

/** One line per recording that a crash, a closed tab or a dead battery cut short. Shown until dismissed. */
function showRecovered(recovered) {
  const host = document.getElementById('notices');
  for (const rec of recovered) {
    const at = rec.endedAt || rec.gaps?.[rec.gaps.length - 1]?.at || rec.heartbeatAt || rec.createdAt;
    const notice = h('div', { class: 'notice', role: 'status' },
      h('p', { class: 'notice-text', text: `A recording was interrupted at ${clock(at)}. What was captured is saved.` }),
      h('a', { class: 'link', href: `#/recording/${encodeURIComponent(rec.id)}`, onclick: () => notice.remove() }, 'Open it'),
      h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Dismiss', onclick: () => notice.remove() }, icon('close', 18)));
    host.appendChild(notice);
  }
}

function showFatal(message) {
  const main = document.getElementById('main');
  append(clear(main), [h('div', { class: 'empty' },
    h('h1', { class: 'page-title', text: 'Longhand could not start' }),
    h('p', { text: message }),
    button('Reload', { kind: 'primary', onclick: () => location.reload() }))]);
}

async function start() {
  try {
    await loadSettings();
  } catch (err) {
    console.error('[app] storage unavailable', err);
    // Most often a private window, or a browser set to block site data: nothing could be saved.
    showFatal('This browser is not letting Longhand save anything on this device, so recordings could not be kept. If this is a private window, open Longhand in a normal window. Otherwise allow site data for this page in the browser settings, then reload.');
    return;
  }

  const recorder = getRecorder();
  const markCurrent = buildHeader(recorder);

  // Turns audio left behind by a crash into a finished recording. Must come before the first screen so the
  // Library never shows a half-saved recording. On the phone apps this can also re-attach to a recording
  // that kept running while the page was reloaded; the Record screen then opens live.
  let recovered = [];
  try { recovered = await recorder.recoverInterrupted(); } catch (err) { console.error('[app] recovery failed', err); }
  if (recovered?.length) showRecovered(recovered);

  const isRecording = () => recorder.state !== 'idle';
  const recordingEnded = registerServiceWorker(isRecording);
  recorder.on('state', ({ state }) => { if (state === 'idle') recordingEnded(); });

  // Recorder problems are shown whichever screen is open.
  recorder.on('error', ({ error }) => toastError(error, 'Recording hit a problem.'));
  recorder.on('interrupted', ({ reason }) => {
    if (currentPath() !== '/') toast(`Recording stopped. ${reason || ''}`.trim(), 'error', { action: { label: 'Open recorder', onclick: () => navigate('/') } });
  });

  // Closing or reloading the tab ends a web recording, so ask first. (Browsers show their own wording.)
  window.addEventListener('beforeunload', (e) => {
    if (!isRecording() || isNative()) return;
    e.preventDefault();
    e.returnValue = '';
  });

  startRouter(document.getElementById('main'), ROUTES, markCurrent);

  // First visit: a short welcome. It can be skipped in one tap and never stands between a person and Record
  // for longer than that.
  if (!isRecording() && !(await kvGet('ui:welcomed').catch(() => true))) {
    const { showWelcome } = await import('./ui/welcome.js');
    showWelcome();
  }
}

start();
