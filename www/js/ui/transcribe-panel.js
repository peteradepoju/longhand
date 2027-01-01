// Transcribe panel on the recording screen: choose cloud or on-device, see what it will cost or how long it
// will take, start, watch progress, cancel, resume. The choice here is for this recording only; Settings
// holds the defaults.
import { getRecording } from '../core/db.js';
import { getSetting, hasKey } from '../core/settings.js';
import { CLOUD_PROVIDERS, DEVICE_MODELS, transcribeRecording, estimateJob, deviceSupport, testCloudKey, isTranscribing } from '../stt/index.js';
import { h, clear, append, button, chip, choiceGroup, field, select, messageFor } from './dom.js';
import { keyField } from './key-field.js';
import { startJob, getJob, isAbort } from './jobs.js';
import { costWords, waitWords } from './format.js';

const providerById = (id) => CLOUD_PROVIDERS.find((p) => p.id === id) || CLOUD_PROVIDERS[0];

export function transcribePanel(recId) {
  const body = h('div', { class: 'panel-body' });
  const status = h('span', { class: 'panel-chip' });
  const el = h('section', { class: 'panel', id: 'transcribe-panel', 'aria-labelledby': 'transcribe-title' },
    h('div', { class: 'panel-head' }, h('h2', { class: 'panel-title', id: 'transcribe-title', text: 'Transcript' }), status), body);

  const jobKey = `stt:${recId}`;
  let rec = null;
  let engine = null;
  let provider = null;
  let expanded = false;          // a finished transcript shows one line until "Transcribe again" is pressed
  let lastError = '';
  let keyUi = null;
  let dead = false;
  let offJob = [];

  function setChip() {
    const t = rec?.transcript?.status;
    clear(status);
    if (getJob(jobKey)) status.appendChild(chip('Working'));
    else if (t === 'done') status.appendChild(chip('Transcribed', 'done'));
    else if (t === 'partial') status.appendChild(chip('Partly done'));
    else if (t === 'error') status.appendChild(chip('Stopped', 'warn'));
  }

  // ---------- running ----------

  function renderRunning(job) {
    const bar = h('progress', { class: 'progress', max: '1', value: '0', 'aria-label': 'Transcription progress' });
    const msg = h('p', { class: 'progress-text', role: 'status', 'aria-live': 'polite', text: 'Getting ready' });
    const cancelBtn = button('Cancel', { onclick: () => { cancelBtn.disabled = true; msg.textContent = 'Stopping. What is done so far is kept.'; job.cancel(); } });
    const paint = (p) => {
      if (!p) return;
      if (Number.isFinite(p.fraction)) bar.value = Math.max(0, Math.min(1, p.fraction));
      if (p.message && !cancelBtn.disabled) msg.textContent = p.message;
    };
    paint(job.progress);
    offJob.forEach((off) => off());
    offJob = [job.on('progress', paint), job.on('done', ({ error }) => {
      if (error && !isAbort(error)) lastError = messageFor(error, 'Transcription stopped unexpectedly. Press Resume to carry on from where it stopped.');
      refresh();
    })];
    append(clear(body), [bar, msg,
      h('p', { class: 'hint', text: 'You can look at other screens while this runs. Keep Longhand open.' }),
      h('div', { class: 'panel-actions' }, cancelBtn)]);
  }

  // ---------- idle ----------

  function start(redo) {
    lastError = '';
    const chosen = { engine, provider: engine === 'cloud' ? provider : undefined, redo };
    const go = () => {
      const job = startJob(jobKey, ({ signal, onProgress }) => transcribeRecording(recId, { ...chosen, signal, onProgress }));
      expanded = false;
      setChip();
      renderRunning(job);
    };
    if (engine !== 'cloud') { go(); return; }
    // Whatever is typed in the key field counts, whether or not Test was pressed.
    Promise.resolve(keyUi?.save()).then(() => {
      if (provider !== 'custom' && !hasKey(provider)) {
        lastError = 'No key yet. Paste one above, or choose On this device.';
        renderIdle();
        return;
      }
      go();
    }).catch((err) => { lastError = messageFor(err, 'The key could not be saved.'); renderIdle(); });
  }

  function renderIdle() {
    const t = rec.transcript || {};
    keyUi = null;
    clear(body);

    if (!rec.segmentCount && !rec.audioMs) {
      body.appendChild(h('p', { class: 'hint', text: 'This recording has no audio, so there is nothing to transcribe.' }));
      return;
    }

    if (t.status === 'done' && !expanded) {
      const who = t.engine === 'device' ? 'on this device' : `with ${providerById(t.provider).label}`;
      append(body, [
        h('p', { class: 'panel-line', text: `Transcribed ${who}.` }),
        h('div', { class: 'panel-actions' }, button('Transcribe again', { onclick: () => { expanded = true; renderIdle(); } })),
      ]);
      return;
    }

    if (t.status === 'partial') body.appendChild(h('p', { class: 'panel-line', text: `Part of this recording is transcribed (${t.segmentsDone || 0} of ${rec.segmentCount} parts). Resume to do the rest.` }));
    if (t.status === 'error' && t.error && !lastError) lastError = t.error;

    const p = providerById(provider);
    const estimate = h('p', { class: 'estimate', id: 'stt-estimate', text: '\u00a0' });
    const details = h('div', { class: 'engine-details' });

    append(body, [
      choiceGroup({
        legend: 'How to transcribe', hideLegend: true, name: 'engine', value: engine,
        options: [
          { value: 'cloud', label: 'With a cloud service', detail: 'Most accurate, about 4 cents per hour. Needs a key.' },
          { value: 'device', label: 'On this device', detail: 'Free and private. Slower, and the first run downloads a model.' },
        ],
        onchange: (v) => { engine = v; lastError = ''; renderIdle(); },
      }),
      details,
    ]);

    if (engine === 'cloud') {
      details.appendChild(field('Service', select(CLOUD_PROVIDERS.map((c) => ({ value: c.id, label: c.label })), provider,
        (v) => { provider = v; lastError = ''; renderIdle(); }, { id: 'stt-provider' }), p.note));
      if (p.id === 'custom') {
        if (!getSetting('customBaseUrl')) details.appendChild(h('p', { class: 'hint' }, 'The address of your custom service is not set yet. ', h('a', { class: 'link', href: '#/settings' }, 'Add it in Settings')));
      } else if (!hasKey(p.id)) {
        keyUi = keyField({
          settingKey: p.keySetting, label: `${p.label} key`, helpUrl: p.keyHelpUrl, helpLabel: `Get a ${p.label} key`,
          test: () => testCloudKey(p.id),
          hint: 'No key yet. Paste one here, or transcribe on this device. The key stays on this device.',
        });
        details.appendChild(keyUi.el);
      }
    } else {
      const note = h('p', { class: 'hint', id: 'device-note', text: '\u00a0' });
      details.appendChild(note);
      deviceSupport().then((support) => {
        if (dead) return;
        const chosen = getSetting('deviceModel');
        const model = DEVICE_MODELS.find((m) => m.id === (chosen === 'auto' ? support.recommendedModel : chosen)) || DEVICE_MODELS[0];
        note.textContent = `Uses ${model.label.replace(/\s*\(.*\)$/, '')}: about ${model.sizeMb} MB, downloaded once and then kept on this device. ${support.warning}`.trim();
      }).catch(() => { note.textContent = ''; });
    }

    body.appendChild(estimate);
    if (lastError) body.appendChild(h('p', { class: 'inline-error', role: 'alert', text: lastError }));

    const resumable = t.status === 'partial' || t.status === 'error';
    const redoing = t.status === 'done';
    body.appendChild(h('div', { class: 'panel-actions' },
      button(redoing ? 'Transcribe again' : resumable ? 'Resume' : 'Transcribe', { kind: 'primary', id: 'transcribe-btn', onclick: () => start(redoing) }),
      resumable && (t.segmentsDone || 0) > 0 ? button('Start over', { kind: 'quiet', onclick: () => start(true) }) : null,
      redoing ? button('Keep this transcript', { kind: 'quiet', onclick: () => { expanded = false; renderIdle(); } }) : null));

    const forEngine = engine;
    const forProvider = provider;
    estimateJob(recId, { engine, provider: engine === 'cloud' ? provider : undefined }).then((e) => {
      if (dead || forEngine !== engine || forProvider !== provider || !estimate.isConnected) return;
      if (engine === 'cloud') estimate.textContent = costWords(resumable ? e.remainingCostUsd : e.costUsd);
      // The module only estimates the part that is still to do, so there is no figure for doing it all again.
      else estimate.textContent = redoing ? '' : `This should take ${waitWords(e.estimatedMs || 0)} on this device.`;
    }).catch(() => { estimate.textContent = ''; });
  }

  // ---------- wiring ----------

  async function refresh() {
    // estimateJob also tidies up a "running" status left behind by a job that died with a closed tab.
    if (!isTranscribing(recId)) await estimateJob(recId, {}).catch(() => {});
    const fresh = await getRecording(recId);
    if (dead || !fresh) return;
    rec = fresh;
    if (!engine) engine = rec.transcript?.engine || getSetting('sttEngine') || 'cloud';
    if (!provider) provider = rec.transcript?.provider || getSetting('cloudProvider') || 'groq';
    setChip();
    const job = getJob(jobKey);
    if (job) renderRunning(job); else renderIdle();
  }

  return {
    el,
    ready: refresh(),
    destroy() { dead = true; offJob.forEach((off) => off()); },
  };
}
