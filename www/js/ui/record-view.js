// Record: the home screen. Idle, it is a type, an optional name, and one big button. Live, it is a timer,
// a level meter and Stop. Everything shown while recording comes from recorder events.
import { getRecorder } from '../recorder/index.js';
import { getSetting } from '../core/settings.js';
import { isNative, isPhone, supports, isStandalone } from '../core/platform.js';
import { formatDuration, formatBytes } from '../core/util.js';
import { h, clear, append, choiceGroup, toast, toastError, messageFor } from './dom.js';
import { icon } from './icons.js';
import { navigate } from './router.js';
import { KINDS, defaultTitle } from './format.js';
import { openDim } from './dim.js';

// What the person has chosen but not yet recorded. Kept while they look at other screens.
const draft = { kind: 'meeting', mode: 'session', title: '' };

const MODE_HINT = {
  session: 'Records everything from Record to Stop.',
  allday: 'For leaving it on for hours. Long silences are skipped, so the file stays small.',
};
const METER_BARS = 36;
const QUIET_AFTER_MS = 3000;       // matches the recorder: after 3 s without speech it stops keeping audio

const webOnPhone = () => isPhone() && !isNative();

export function recordView(outlet) {
  const recorder = getRecorder();
  const root = h('section', { class: 'view view-record' });
  outlet.appendChild(root);

  let shown = null;                // 'idle' | 'live': which layout is on screen
  let stopping = false;
  let liveOffs = [];
  let closeDim = null;

  const dropLive = () => { liveOffs.forEach((off) => off()); liveOffs = []; };

  function render() {
    dropLive();
    clear(root);
    shown = recorder.state === 'idle' ? 'idle' : 'live';
    if (shown === 'idle') renderIdle(); else renderLive();
  }

  // ---------- idle ----------

  function renderIdle() {
    const titleInput = h('input', {
      class: 'input', type: 'text', id: 'rec-title', maxlength: '120', autocomplete: 'off', enterkeyhint: 'done',
      value: draft.title, placeholder: defaultTitle(draft.kind), oninput: () => { draft.title = titleInput.value; },
    });
    const modeHint = h('p', { class: 'hint center', text: MODE_HINT[draft.mode] });
    const problem = h('p', { class: 'inline-error', role: 'alert', hidden: true });
    const label = h('span', { class: 'record-label', text: 'Record' });
    const recordBtn = h('button', { type: 'button', class: 'record-btn', id: 'record-btn', 'aria-label': 'Start recording' },
      h('span', { class: 'record-ring', 'aria-hidden': 'true' }, h('span', { class: 'record-dot' })), label);

    recordBtn.addEventListener('click', () => {
      if (recordBtn.disabled) return;
      recordBtn.disabled = true;
      label.textContent = 'Starting';
      problem.hidden = true;
      // start() is called right here, inside the tap, because the browser only shows the microphone
      // question and starts audio in direct response to a tap.
      recorder.start({ title: draft.title.trim() || defaultTitle(draft.kind), kind: draft.kind, mode: draft.mode })
        .then(() => { draft.title = ''; })
        .catch((err) => {
          recordBtn.disabled = false;
          label.textContent = 'Record';
          problem.textContent = messageFor(err, 'Recording could not start. Check that a microphone is connected and allowed for this page, then try again.');
          problem.hidden = false;
        });
    });

    append(root, [
      h('h1', { class: 'page-title center', text: 'What are you recording?' }),
      choiceGroup({
        legend: 'Type of recording', hideLegend: true, name: 'kind', layout: 'segmented', options: KINDS, value: draft.kind,
        onchange: (v) => { draft.kind = v; titleInput.placeholder = defaultTitle(v); },
      }),
      h('div', { class: 'field' },
        h('label', { class: 'label', for: 'rec-title' }, 'Name ', h('span', { class: 'optional', text: 'optional, you can add it later' })),
        titleInput),
      choiceGroup({
        legend: 'How long', hideLegend: true, name: 'mode', layout: 'segmented',
        options: [{ value: 'session', label: 'One session' }, { value: 'allday', label: 'All day' }], value: draft.mode,
        onchange: (v) => { draft.mode = v; modeHint.textContent = MODE_HINT[v]; },
      }),
      modeHint,
      h('div', { class: 'record-stage' }, recordBtn, problem),
      // Added to the home screen, this is still the web version and still pauses when the phone locks. The
      // words must not suggest otherwise: someone would lock the phone and lose a sermon.
      webOnPhone() ? h('p', { class: 'hint center phone-note', id: 'phone-note' },
        isStandalone()
          ? 'Longhand on your home screen is still the web version. Locking the phone or switching apps pauses recording, so keep this screen open. The separate Longhand phone app records with the screen locked. '
          : 'This web version records only while it is open on screen. Locking the phone or switching apps pauses recording, and adding it to the home screen does not change that. The separate Longhand phone app records with the screen locked. ',
        h('a', { class: 'link', href: '#/help' }, 'How to get the phone app')) : null,
    ]);
  }

  // ---------- live ----------

  function statusText() {
    if (stopping) return 'Saving your recording';
    if (recorder.state === 'paused') return 'Paused. Nothing is being recorded.';
    if (recorder.state === 'interrupted') return 'Recording has stopped.';
    if (isNative()) return 'Recording. You can lock the phone.';
    if (webOnPhone()) return 'Recording. Keep this screen open.';
    return 'Recording. Keep this tab open.';
  }

  function renderLive() {
    const rec = recorder.current;
    const status = h('p', { class: 'live-status', role: 'status', 'aria-live': 'polite', id: 'live-status' },
      h('span', { class: 'live-dot', 'aria-hidden': 'true' }), h('span', { class: 'live-status-text', text: statusText() }));
    const timer = h('div', { class: 'timer', role: 'timer', 'aria-label': 'Time since recording started', id: 'timer', text: formatDuration(rec?.elapsedMs || 0) });
    const kept = h('span', { id: 'kept-audio', text: formatDuration(rec?.audioMs || 0) });
    const size = h('span', { id: 'kept-size', text: formatBytes(rec?.bytes || 0) });
    const quiet = h('p', { class: 'hint center quiet-note', hidden: true, text: 'Listening. Silence is not being kept.' });

    const bars = Array.from({ length: METER_BARS }, () => h('span', { class: 'meter-bar' }));
    const meter = h('div', { class: 'meter', id: 'meter', 'aria-hidden': 'true' }, bars);
    const levels = new Array(METER_BARS).fill(0);
    let lastSpeech = performance.now();

    const bannerText = h('p', { class: 'banner-text' });
    const banner = h('div', { class: 'banner', role: 'alert', hidden: true },
      icon('warn', 22), h('div', { class: 'banner-body' }, h('strong', { text: 'Recording stopped' }), bannerText),
      h('button', { type: 'button', class: 'btn btn-on-accent', onclick: () => recorder.resume() }, 'Resume'));
    const showBanner = (reason) => {
      bannerText.textContent = reason || 'The microphone is not available right now.';
      banner.hidden = false;
    };

    const pauseLabel = h('span', { class: 'ctl-label', text: 'Pause' });
    const pauseIcon = h('span', { class: 'ctl-circle' }, icon('pause', 26));
    const pauseBtn = h('button', { type: 'button', class: 'ctl', id: 'pause-btn' }, pauseIcon, pauseLabel);
    const stopBtn = h('button', { type: 'button', class: 'ctl ctl-stop', id: 'stop-btn', 'aria-label': 'Stop and save' },
      h('span', { class: 'record-ring', 'aria-hidden': 'true' }, h('span', { class: 'stop-square' })), h('span', { class: 'ctl-label', text: 'Stop' }));
    const dimBtn = h('button', { type: 'button', class: 'ctl', id: 'dim-btn' }, h('span', { class: 'ctl-circle' }, icon('moon', 24)), h('span', { class: 'ctl-label', text: 'Dim screen' }));

    const sync = () => {
      const s = recorder.state;
      root.dataset.state = stopping ? 'saving' : s;
      status.lastChild.textContent = statusText();
      pauseLabel.textContent = s === 'paused' ? 'Resume' : 'Pause';
      clear(pauseIcon).appendChild(icon(s === 'paused' ? 'play' : 'pause', 26));
      pauseBtn.disabled = stopping || s === 'interrupted';
      stopBtn.disabled = stopping;
      dimBtn.disabled = stopping;
      if (s !== 'interrupted') banner.hidden = true;
      else if (banner.hidden) showBanner(rec?.gaps?.[rec.gaps.length - 1]?.reason);
      if (s !== 'recording') quiet.hidden = true;
    };

    pauseBtn.addEventListener('click', () => {
      // Both calls are safe to fire and forget: problems come back as 'error' events.
      if (recorder.state === 'paused') recorder.resume(); else if (recorder.state === 'recording') recorder.pause();
    });
    dimBtn.addEventListener('click', () => { closeDim?.(); closeDim = openDim(recorder); });
    stopBtn.addEventListener('click', async () => {
      if (stopping) return;
      stopping = true;
      sync();
      try {
        // Takes about a second on the web (the last words are still in the pipeline) and longer on a phone
        // after hours with the screen locked.
        const done = await recorder.stop();
        stopping = false;
        if (done?.id) navigate(`/recording/${encodeURIComponent(done.id)}`);
        else render();
      } catch (err) {
        stopping = false;
        toastError(err, 'The recording could not be finished cleanly. What was captured is saved in the Library.');
        render();
      }
    });

    liveOffs.push(
      recorder.on('tick', ({ elapsedMs, audioMs, bytes }) => {
        timer.textContent = formatDuration(elapsedMs);
        kept.textContent = formatDuration(audioMs);
        size.textContent = formatBytes(bytes);
      }),
      recorder.on('level', ({ rms, speaking }) => {
        // Speech sits between about 0.02 and 0.3, so a square root spreads it over the meter's height.
        levels.push(Math.min(1, Math.sqrt(rms) * 1.6));
        levels.shift();
        for (let i = 0; i < METER_BARS; i++) bars[i].style.transform = `scaleY(${Math.max(0.05, levels[i]).toFixed(3)})`;
        meter.classList.toggle('is-speaking', speaking);
        const now = performance.now();
        if (speaking) lastSpeech = now;
        // Only say "not being kept" when that is true for this recording.
        quiet.hidden = !(rec?.skipSilence && recorder.state === 'recording' && now - lastSpeech > QUIET_AFTER_MS);
      }),
      recorder.on('interrupted', ({ reason }) => showBanner(reason)),
      recorder.on('resumed', () => { banner.hidden = true; }),
    );

    const notes = [];
    if (webOnPhone()) {
      notes.push('Locking the phone or switching apps pauses recording.');
      if (getSetting('keepScreenOn') && supports.wakeLock()) notes.push('The screen stays on while this records. Dim screen makes it dark for a pocket or a lectern.');
    }

    append(root, [
      banner,
      status,
      h('p', { class: 'live-title', text: rec?.title || '' }),
      timer,
      meter,
      h('p', { class: 'live-stats' }, 'Kept audio ', kept, h('span', { class: 'sep', 'aria-hidden': 'true', text: ' · ' }), size),
      quiet,
      h('div', { class: 'controls' }, pauseBtn, stopBtn, isNative() ? null : dimBtn),
      notes.length ? h('p', { class: 'hint center phone-note', text: notes.join(' ') }) : null,
    ]);
    sync();
    liveOffs.push(recorder.on('state', sync));
  }

  // ---------- wiring ----------

  // A recording deleted from another window ends without being saved; the recorder says so in an 'error' event.
  let discarded = false;
  const offError = recorder.on('error', ({ error }) => { if (error?.code === 'deleted') discarded = true; });
  const offState = recorder.on('state', ({ state }) => {
    const want = state === 'idle' ? 'idle' : 'live';
    if (want === 'live') discarded = false;
    if (stopping || want === shown) return;
    // On Android the person can stop from the notification, so 'idle' can arrive without Stop being tapped here.
    if (want === 'idle' && !discarded) toast('Recording saved. It is in the Library.', 'success');
    render();
  });

  render();
  return () => { offState(); offError(); dropLive(); closeDim?.(); };
}
