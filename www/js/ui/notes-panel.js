// Notes panel on the recording screen: says which AI will write the notes (or that it will be plain
// formatting with no AI), and runs the job.
import { bus } from '../core/events.js';
import { getRecording } from '../core/db.js';
import { NOTES_BACKENDS, resolveBackend, generateNotes } from '../notes/index.js';
import { h, clear, append, button, chip, messageFor } from './dom.js';
import { startJob, getJob, isAbort } from './jobs.js';

export function notesPanel(recId) {
  const body = h('div', { class: 'panel-body' });
  const status = h('span', { class: 'panel-chip' });
  const el = h('section', { class: 'panel', id: 'notes-panel', 'aria-labelledby': 'notes-title' },
    h('div', { class: 'panel-head' }, h('h2', { class: 'panel-title', id: 'notes-title', text: 'Notes' }), status), body);

  const jobKey = `notes:${recId}`;
  let rec = null;
  let lastError = '';
  let dead = false;
  let offJob = [];

  function renderRunning(job) {
    const msg = h('p', { class: 'progress-text', role: 'status', 'aria-live': 'polite', text: 'Writing notes' });
    const cancelBtn = button('Cancel', { onclick: () => { cancelBtn.disabled = true; job.cancel(); } });
    const paint = (p) => { if (p?.message) msg.textContent = p.message; };
    paint(job.progress);
    offJob.forEach((off) => off());
    offJob = [job.on('progress', paint), job.on('done', ({ error }) => {
      if (error && !isAbort(error)) lastError = messageFor(error, 'The notes could not be written. Try again in a moment.');
      refresh();
    })];
    // A short transcript gives no steps in between and a careful model can take a minute, so this is a
    // spinner with words and not a bar that would sit at zero.
    append(clear(body), [
      h('div', { class: 'working' }, h('span', { class: 'spinner', 'aria-hidden': 'true' }), msg),
      h('div', { class: 'panel-actions' }, cancelBtn)]);
  }

  function renderIdle() {
    clear(body);
    const backend = resolveBackend();
    const ai = backend.id === 'basic' ? null : NOTES_BACKENDS.find((b) => b.id === backend.id);
    const t = rec.transcript?.status;
    const hasTranscript = t === 'done' || t === 'partial';
    const have = rec.notes?.status === 'done';

    body.appendChild(ai
      ? h('p', { class: 'panel-line', id: 'notes-backend', text: `Written by ${ai.label}: a summary, ${rec.kind === 'sermon' ? 'scripture references, main points and quotes' : 'key points, decisions and action items'}, with topic headings in the transcript.` })
      : h('p', { class: 'panel-line', id: 'notes-backend' }, 'Basic formatting, no AI: the transcript is divided into timed sections. For a summary and key points, ',
        h('a', { class: 'link', href: '#/settings' }, 'add an AI key in Settings'), '.'));
    if (ai && !hasTranscript) body.appendChild(h('p', { class: 'hint', text: 'Transcribe the recording first. Notes are written from the transcript.' }));
    if (t === 'partial') body.appendChild(h('p', { class: 'hint', text: 'Only part of the recording is transcribed, so notes would cover only that part.' }));
    if (!ai && !hasTranscript) body.appendChild(h('p', { class: 'hint', text: 'Transcribe the recording first.' }));

    const error = lastError || (rec.notes?.status === 'error' ? rec.notes.error : '');
    if (error) body.appendChild(h('p', { class: 'inline-error', role: 'alert', text: error }));

    body.appendChild(h('div', { class: 'panel-actions' },
      button(have ? 'Write notes again' : 'Generate notes', {
        kind: have ? '' : 'primary', id: 'notes-btn', disabled: !hasTranscript,
        onclick: () => {
          lastError = '';
          const job = startJob(jobKey, ({ signal, onProgress }) => generateNotes(recId, { kind: rec.kind, signal, onProgress }));
          setChip();
          renderRunning(job);
        },
      })));
  }

  function setChip() {
    clear(status);
    if (getJob(jobKey)) status.appendChild(chip('Working'));
    else if (rec?.notes?.status === 'done') status.appendChild(chip('Notes ready', 'done'));
  }

  async function refresh() {
    const fresh = await getRecording(recId);
    if (dead || !fresh) return;
    rec = fresh;
    setChip();
    const job = getJob(jobKey);
    if (job) renderRunning(job); else renderIdle();
  }

  // The button unlocks when a transcript arrives, the wording follows the type of recording, and the named
  // AI follows the keys in Settings.
  const offs = [
    bus.on('transcript-changed', ({ recId: id }) => { if (id === recId && !getJob(jobKey)) refresh(); }),
    bus.on('recordings-changed', ({ id } = {}) => { if ((!id || id === recId) && !getJob(jobKey)) refresh(); }),
    bus.on('settings-changed', () => { if (!getJob(jobKey)) refresh(); }),
  ];

  return {
    el,
    ready: refresh(),
    destroy() { dead = true; offs.forEach((off) => off()); offJob.forEach((off) => off()); },
  };
}
