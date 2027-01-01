// Library: every recording on this device, newest first, with what has been done to each.
import { bus } from '../core/events.js';
import { listRecordings, deleteRecording, storageInfo } from '../core/db.js';
import { formatDurationWords, formatBytes } from '../core/util.js';
import { getRecorder } from '../recorder/index.js';
import { h, clear, append, chip, confirmDialog, toast, toastError } from './dom.js';
import { icon } from './icons.js';
import { shortDate, clock, storageWords } from './format.js';

// A live recording saves a heartbeat every 10 s (about once a minute from a tab in the background).
const LIVE_HEARTBEAT_MS = 90_000;

/**
 * True when another Longhand window or tab is writing this recording right now. Such a recording must not be
 * deleted or opened here: the other window would go on writing audio that no longer belongs to anything.
 */
export function liveElsewhere(rec, liveId = null) {
  if (!rec || rec.id === liveId) return false;
  return (rec.status === 'recording' || rec.status === 'interrupted') && Date.now() - (rec.heartbeatAt || 0) < LIVE_HEARTBEAT_MS;
}

/** Chips that say where a recording stands. Shared with the detail screen. */
export function stateChips(rec, liveId) {
  const chips = [];
  if (rec.id === liveId) return [chip('Recording now', 'live')];
  if (liveElsewhere(rec, liveId)) return [chip('Recording in another window', 'live')];
  const gaps = rec.gaps?.length || 0;
  if (gaps) chips.push(chip(gaps === 1 ? '1 interruption' : `${gaps} interruptions`, 'warn'));
  const t = rec.transcript?.status;
  if (t === 'done') chips.push(chip('Transcribed', 'done'));
  else if (t === 'partial' || t === 'running') chips.push(chip('Partly transcribed'));
  else if (t === 'error') chips.push(chip('Transcript stopped', 'warn'));
  if (rec.notes?.status === 'done') chips.push(chip('Notes ready', 'done'));
  return chips;
}

export async function libraryView(outlet) {
  const recorder = getRecorder();
  const list = h('ul', { class: 'rec-list', id: 'rec-list' });
  const storage = h('p', { class: 'hint storage-line', id: 'storage-line' });
  const count = h('p', { class: 'page-sub' });
  outlet.appendChild(h('section', { class: 'view view-library' },
    h('h1', { class: 'page-title', text: 'Library' }), count, list, storage));

  async function remove(rec) {
    const ok = await confirmDialog({
      title: 'Delete this recording?',
      body: `"${rec.title}" and its transcript and notes will be removed from this device. This cannot be undone.`,
      confirmLabel: 'Delete', cancelLabel: 'Keep', danger: true,
    });
    if (!ok) return;
    try {
      await deleteRecording(rec.id);
      bus.emit('recordings-changed', { id: rec.id });
      toast('Recording deleted.', 'success');
    } catch (err) {
      toastError(err, 'The recording could not be deleted. Reload the app and try again.');
    }
  }

  function row(rec, liveId) {
    const isLive = rec.id === liveId;
    const busy = isLive || liveElsewhere(rec, liveId);
    const length = rec.audioMs || rec.elapsedMs || 0;
    const meta = [`${shortDate(rec.createdAt)}, ${clock(rec.createdAt)}`, formatDurationWords(length), formatBytes(rec.bytes)];
    return h('li', { class: 'rec-row', dataset: { id: rec.id } },
      h('a', { class: 'rec-link', href: isLive ? '#/' : `#/recording/${encodeURIComponent(rec.id)}` },
        h('span', { class: 'rec-title', text: rec.title || 'Recording' }),
        h('span', { class: 'rec-meta' }, meta.map((m, i) => [i ? h('span', { class: 'sep', 'aria-hidden': 'true', text: ' · ' }) : null, h('span', { class: i === 1 ? 'rec-duration' : null, text: m })])),
        h('span', { class: 'chips' }, stateChips(rec, liveId))),
      // A recording that is still being written must not be deleted from under the recorder.
      busy ? null : h('button', { type: 'button', class: 'icon-btn rec-delete', 'aria-label': `Delete ${rec.title || 'recording'}`, onclick: () => remove(rec) }, icon('trash', 20)));
  }

  let token = 0;
  async function refresh() {
    const mine = ++token;
    const [recs, info] = await Promise.all([listRecordings(), storageInfo()]);
    if (mine !== token) return;
    const liveId = recorder.current?.id || null;
    clear(list);
    if (!recs.length) {
      count.textContent = '';
      list.appendChild(h('li', { class: 'empty' },
        h('p', { class: 'empty-title', text: 'Nothing recorded yet' }),
        h('p', { text: 'Recordings are kept on this device and listed here, newest first.' }),
        h('a', { class: 'btn btn-primary', href: '#/' }, 'Start a recording')));
    } else {
      const total = recs.reduce((n, r) => n + (r.audioMs || 0), 0);
      count.textContent = `${recs.length} ${recs.length === 1 ? 'recording' : 'recordings'}, ${formatDurationWords(total)} of audio`;
      append(list, recs.map((r) => row(r, liveId)));
    }
    const words = storageWords(info);
    storage.textContent = words ? `${words} Recordings never leave this device unless you export them or choose cloud transcription.` : '';
  }

  const offs = [
    bus.on('recordings-changed', refresh),
    bus.on('transcript-changed', refresh),
    bus.on('notes-changed', refresh),
  ];
  await refresh();
  return () => { token++; offs.forEach((off) => off()); };
}
