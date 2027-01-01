// One recording: listen, rename, transcribe, write notes, read, export.
import { bus } from '../core/events.js';
import { getRecording, patchRecording, deleteRecording } from '../core/db.js';
import { formatDurationWords, formatBytes, formatDate } from '../core/util.js';
import { getRecorder } from '../recorder/index.js';
import { h, clear, append, button, select, confirmDialog, toast, toastError } from './dom.js';
import { icon } from './icons.js';
import { navigate } from './router.js';
import { KINDS, clock } from './format.js';
import { stateChips, liveElsewhere } from './library-view.js';
import { createPlayer } from './player.js';
import { transcribePanel } from './transcribe-panel.js';
import { notesPanel } from './notes-panel.js';
import { loadDocument, renderNotes, renderTranscript } from './document-view.js';
import { openExportMenu } from './export-menu.js';

const RELOAD_EVERY_MS = 1500;      // while a transcript is arriving part by part, redraw at most this often

function message(outlet, title, text, href, linkLabel) {
  outlet.appendChild(h('section', { class: 'view' }, h('div', { class: 'empty' },
    h('h1', { class: 'page-title', text: title }), h('p', { text }), h('a', { class: 'btn btn-primary', href }, linkLabel))));
}

export async function detailView(outlet, recId) {
  let rec = await getRecording(recId);
  if (!rec) {
    message(outlet, 'Recording not found', 'It may have been deleted, or it was made on another device. Recordings are kept only on the device that made them.', '#/library', 'Go to the Library');
    return;
  }
  if (getRecorder().current?.id === recId) {
    message(outlet, 'Still recording', 'This recording is in progress. Stop it first, then it can be played, transcribed and exported here.', '#/', 'Go to the recorder');
    return;
  }
  if (liveElsewhere(rec)) {
    message(outlet, 'Still recording', 'This recording is in progress in another Longhand window or tab. Stop it there first, then it can be played, transcribed and exported here.', '#/library', 'Go to the Library');
    return;
  }

  let dead = false;
  let doc = { notes: [], transcript: [] };
  let tab = null;                  // 'notes' | 'transcript'; null until the first load decides
  let shown = 0;                   // how much of the transcript is drawn, kept across redraws
  let transcriptState = null;

  // ---------- header ----------

  const titleInput = h('input', { class: 'title-input', type: 'text', value: rec.title || '', maxlength: '120', 'aria-label': 'Name of this recording', enterkeyhint: 'done', autocomplete: 'off' });
  titleInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') titleInput.blur(); });
  titleInput.addEventListener('change', async () => {
    const title = titleInput.value.trim();
    if (!title) { titleInput.value = rec.title || ''; return; }       // a recording always keeps a name
    rec = (await patchRecording(recId, { title })) || rec;
    bus.emit('recordings-changed', { id: recId });
  });

  const kindSelect = select(KINDS, rec.kind || 'other', async (kind) => {
    rec = (await patchRecording(recId, { kind })) || rec;
    bus.emit('recordings-changed', { id: recId });
  }, { 'aria-label': 'Type of recording', class: 'input input-small' });

  const meta = h('p', { class: 'detail-meta' });
  const chips = h('span', { class: 'chips' });
  const paintMeta = () => {
    const parts = [`${formatDate(rec.createdAt)}, ${clock(rec.createdAt)}`, formatDurationWords(rec.audioMs || rec.elapsedMs || 0), formatBytes(rec.bytes)];
    meta.textContent = parts.join(' · ');
    append(clear(chips), stateChips(rec, null));
  };
  paintMeta();

  const exportBtn = button('Export', { kind: 'primary', iconName: 'download', id: 'export-btn', onclick: () => openExportMenu(rec, { hasDocument: doc.notes.length + doc.transcript.length > 0, hasAudio: (rec.segmentCount || 0) > 0 }) });
  const deleteBtn = button('Delete', { kind: 'quiet', iconName: 'trash', id: 'delete-btn', class: 'btn btn-quiet btn-icon-narrow', onclick: async () => {
    const ok = await confirmDialog({
      title: 'Delete this recording?',
      body: `"${rec.title}" and its transcript and notes will be removed from this device. This cannot be undone.`,
      confirmLabel: 'Delete', cancelLabel: 'Keep', danger: true,
    });
    if (!ok) return;
    try {
      await deleteRecording(recId);
      bus.emit('recordings-changed', { id: recId });
      toast('Recording deleted.', 'success');
      navigate('/library');
    } catch (err) { toastError(err, 'The recording could not be deleted. Reload the app and try again.'); }
  } });

  // ---------- tabs ----------

  const tabBtn = (id, label) => h('button', { type: 'button', class: 'tab', role: 'tab', id: `tab-${id}`, 'aria-controls': 'doc-panel', onclick: () => { tab = id; paintDoc(); } }, label);
  const tabs = { notes: tabBtn('notes', 'Notes'), transcript: tabBtn('transcript', 'Transcript') };
  const panel = h('div', { class: 'doc', id: 'doc-panel', role: 'tabpanel', tabindex: '0' });

  let player = null;
  function paintDoc() {
    for (const [id, b] of Object.entries(tabs)) {
      b.setAttribute('aria-selected', String(id === tab));
      b.tabIndex = id === tab ? 0 : -1;
    }
    panel.setAttribute('aria-labelledby', `tab-${tab}`);
    if (tab === 'notes') {
      transcriptState = null;
      // Basic notes have no summary or lists of their own: their whole result is headings in the transcript.
      renderNotes(panel, doc.notes, rec.notes?.status === 'done'
        ? 'Basic notes divide the transcript into timed sections, which are in the Transcript tab. For a summary and key points, add an AI key in Settings, then write the notes again.'
        : doc.transcript.length
          ? 'No notes yet. Use Generate notes to get a summary and the main points.'
          : 'No notes yet. Notes are written from the transcript, so transcribe the recording first.',
        // Shown when the notes AI gave the document a title of its own (exports carry the same one).
        doc.title && doc.title !== (rec.title || '').trim() ? doc.title : '');
    } else {
      transcriptState = renderTranscript(panel, doc.transcript, {
        shown, onTime: (wall) => player?.seekToWall(wall),
        emptyText: 'No transcript yet. Use Transcribe to turn this recording into text.',
      });
    }
  }
  // Arrow keys move between tabs, as people expect from tabs.
  const tablist = h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Notes and transcript', onkeydown: (e) => {
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    tab = tab === 'notes' ? 'transcript' : 'notes';
    paintDoc();
    tabs[tab].focus();
  } }, tabs.notes, tabs.transcript);

  async function reloadDoc() {
    if (transcriptState) shown = transcriptState.shown;
    const hadNotes = doc.notes.length > 0;
    let fresh = null;
    try { [doc, fresh] = await Promise.all([loadDocument(recId), getRecording(recId)]); } catch (err) { if (!dead) console.error('[detail] document failed', err); return; }
    if (dead) return;
    if (fresh) { rec = fresh; paintMeta(); }
    // Open on the notes when there are some; jump to them the moment they are first written.
    if (tab === null) tab = doc.notes.length ? 'notes' : 'transcript';
    else if (!hadNotes && doc.notes.length) tab = 'notes';
    paintDoc();
  }

  let timer = null;
  let again = false;
  function scheduleReload() {
    if (timer) { again = true; return; }
    reloadDoc();
    timer = setTimeout(() => { timer = null; if (again) { again = false; scheduleReload(); } }, RELOAD_EVERY_MS);
  }

  // ---------- layout ----------

  const playerHost = h('div', { class: 'panel panel-player' }, h('p', { class: 'hint', text: 'Loading audio' }));
  const stt = transcribePanel(recId);
  const notes = notesPanel(recId);

  outlet.appendChild(h('section', { class: 'view view-detail' },
    h('a', { class: 'back-link', href: '#/library' }, icon('back', 18), 'Library'),
    h('header', { class: 'detail-head' },
      titleInput,
      h('div', { class: 'detail-sub' }, meta, chips),
      h('div', { class: 'detail-actions' }, kindSelect, h('span', { class: 'grow' }), deleteBtn, exportBtn)),
    h('div', { class: 'detail-grid' },
      h('aside', { class: 'detail-side', 'aria-label': 'Audio, transcription and notes' }, playerHost, stt.el, notes.el),
      h('div', { class: 'detail-main' }, tablist, panel))));

  createPlayer(recId).then((p) => {
    if (dead) { p.destroy(); return; }
    player = p;
    clear(playerHost).appendChild(p.el);
  }).catch((err) => { console.error('[detail] player failed', err); clear(playerHost).appendChild(h('p', { class: 'hint', text: 'The audio could not be opened.' })); });

  const refreshRec = async () => {
    const fresh = await getRecording(recId);
    if (dead || !fresh) return;
    rec = fresh;
    paintMeta();
  };
  const offs = [
    bus.on('transcript-changed', ({ recId: id }) => { if (id === recId) { refreshRec(); scheduleReload(); } }),
    bus.on('notes-changed', ({ recId: id }) => { if (id === recId) { refreshRec(); scheduleReload(); } }),
    bus.on('recordings-changed', ({ id } = {}) => { if (id === recId) refreshRec(); }),
  ];

  await reloadDoc();

  return () => {
    dead = true;
    clearTimeout(timer);
    offs.forEach((off) => off());
    player?.destroy();
    stt.destroy();
    notes.destroy();
  };
}
