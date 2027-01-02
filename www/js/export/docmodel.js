// Builds the one document model that every export format is rendered from, so Word, PDF, Markdown, text,
// the clipboard and Google Docs always say the same thing in the same order.
import { getRecording, getNotes, listTranscriptParts, listSegmentMeta } from '../core/db.js';
import { getSetting } from '../core/settings.js';
import { formatClock, formatDate, formatDurationWords, fileStem, UserError } from '../core/util.js';

const KIND_LABEL = { meeting: 'Meeting', sermon: 'Sermon', other: 'Recording' };

// The names Longhand gives a recording when none was typed: "Sermon, Jan 3, 10:30 AM" from the Record
// screen, "Meeting, 10:30 AM" from the recorder itself, "Recovered recording, ..." from the phone apps.
const AUTO_TITLE = /^(Meeting|Sermon|Recording|Recovered recording), .*\d{1,2}[:.]\d{2}/;

/**
 * Clock label for documents. Chromium puts a narrow no-break space (U+202F) before AM/PM, which shows as a
 * box in Notepad and cannot be drawn by the standard PDF fonts, so exports always use a plain space.
 */
export function clock(ms, withSeconds = false) {
  return formatClock(ms, withSeconds).replace(/[\u202f\u00a0]/g, ' ');
}

/** US Letter for the countries that use it, A4 for everyone else. Shared by the Word and PDF writers. */
export function usesLetterPaper() {
  const lang = (typeof navigator !== 'undefined' && navigator.language) || 'en-US';
  return /-(US|CA|MX|PH|CL|CO|VE|GT|CR|PA|DO|PR)\b/i.test(lang) || lang.toLowerCase() === 'en';
}

const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const nonEmpty = (list) => (Array.isArray(list) ? list : []).filter(Boolean);

/** "Send the budget (Dana, Friday)" with the owner and due date left out when they are unknown. */
export function actionItemText(item) {
  const task = clean(item?.task);
  if (!task) return '';
  const extra = [clean(item.owner), clean(item.due)].filter(Boolean);
  return extra.length ? `${task} (${extra.join(', ')})` : task;
}

/** One line for an interruption, placed in the transcript where the audio is missing. */
export function gapText(gap) {
  if (gap.unreadable) {
    const secs = clock(gap.at) === clock(gap.until);
    return `The audio from ${clock(gap.at, secs)} to ${clock(gap.until, secs)} could not be read, so it is missing from this transcript.`;
  }
  const reason = clean(gap.reason).replace(/[.\s]+$/, '');
  // A pause that starts and ends in the same minute would read "from 10:30 AM to 10:30 AM", so show seconds.
  const secs = !!gap.resumedAt && clock(gap.at) === clock(gap.resumedAt);
  const head = gap.resumedAt
    ? `Recording paused from ${clock(gap.at, secs)} to ${clock(gap.resumedAt, secs)}`
    : `Recording stopped at ${clock(gap.at)} and did not resume`;
  return reason ? `${head}: ${reason}` : `${head}.`;
}

/**
 * Parts of the recording that were saved after a crash and could not be read by the transcription engine.
 * They hold no text, so without a line in the transcript nobody would know that something is missing there.
 */
async function unreadableGaps(recId) {
  try {
    const parts = (await listTranscriptParts(recId)).filter((p) => p?.note === 'unreadable');
    if (!parts.length) return [];
    const metas = new Map((await listSegmentMeta(recId)).map((m) => [m.idx, m]));
    return parts.map((p) => metas.get(p.segIdx)).filter(Boolean)
      .map((m) => ({ at: m.startWall, until: Math.max(m.startWall, m.endWall || 0), unreadable: true }));
  } catch { return []; }
}

async function loadParagraphs(recId, opts) {
  if (opts._test?.paragraphs) return opts._test.paragraphs;
  // Lazy import: the transcription module is large and exports should not load it until they are used.
  const stt = await import('../stt/index.js');
  return (await stt.getParagraphs(recId)) || [];
}

/** Adds a heading and a list only when the list has something in it: an empty heading is never printed. */
function pushList(blocks, heading, items, type = 'ul') {
  const list = nonEmpty(items.map(clean));
  if (!list.length) return;
  blocks.push({ type: 'h2', text: heading }, { type, items: list });
}

function notesBlocks(notes, kind, paraById, timestamps) {
  const blocks = [];
  const timeOf = (paraId) => {
    const p = timestamps && paraId ? paraById.get(paraId) : null;
    return p ? ` (${clock(p.startWall)})` : '';
  };

  const summary = String(notes.summary ?? '').trim();
  if (summary) {
    blocks.push({ type: 'h2', text: 'Summary' });
    for (const part of summary.split(/\n\s*\n/)) {
      const text = clean(part);
      if (text) blocks.push({ type: 'p', text, time: '', speaker: null });
    }
  }

  const texts = (list) => nonEmpty(list).map((x) => x.text);
  const sermon = notes.sermon || null;
  const sermonSections = () => {
    if (!sermon) return;
    // The same verse is often read more than once; list it once, at the first place it was heard.
    const seen = new Set();
    const refs = [];
    for (const r of nonEmpty(sermon.scripture_refs)) {
      const ref = clean(r.ref);
      if (!ref || seen.has(ref.toLowerCase())) continue;
      seen.add(ref.toLowerCase());
      refs.push(ref + timeOf(r.para_id));
    }
    pushList(blocks, 'Scripture references', refs);
    pushList(blocks, 'Main points', texts(sermon.main_points), 'ol');
    pushList(blocks, 'Notable quotes', nonEmpty(sermon.quotes).filter((q) => clean(q.text)).map((q) => `"${clean(q.text)}"${timeOf(q.para_id)}`));
  };
  const meetingSections = ({ keyPoints = true } = {}) => {
    if (keyPoints) pushList(blocks, 'Key points', texts(notes.key_points));
    pushList(blocks, 'Decisions', texts(notes.decisions));
    pushList(blocks, 'Action items', nonEmpty(notes.action_items).map(actionItemText));
  };

  if (kind === 'sermon') {
    sermonSections();
    // Main points and key points say the same thing for a sermon, so key points only stand in when there
    // are no main points. Decisions and action items are rare in a sermon but are kept when present.
    meetingSections({ keyPoints: !nonEmpty(sermon?.main_points).length });
  } else {
    meetingSections();
    sermonSections();
  }
  return blocks;
}

function transcriptBlocks(paragraphs, notes, gaps, timestamps) {
  const blocks = [];
  if (!paragraphs.length) return blocks;
  blocks.push({ type: 'h2', text: 'Transcript' });

  // Topic headings are keyed by their first paragraph, so a paragraph that no topic covers is still printed.
  const topicAt = new Map();
  for (const t of nonEmpty(notes?.topics)) {
    const title = clean(t.title);
    if (title && t.start_para && !topicAt.has(t.start_para)) topicAt.set(t.start_para, title);
  }

  const pending = [...gaps].filter((g) => g && Number.isFinite(g.at)).sort((a, b) => a.at - b.at);
  for (const p of paragraphs) {
    // A gap goes in front of the first paragraph that starts after the interruption began.
    while (pending.length && pending[0].at <= p.startWall) blocks.push({ type: 'gap', text: gapText(pending.shift()) });
    const title = topicAt.get(p.id);
    if (title) blocks.push({ type: 'h3', text: title });
    // `aside` marks a voice that is not the one doing most of the talking. It is carried through so the
    // transcript on screen can show it quietly; the transcript itself always keeps every word.
    blocks.push({ type: 'p', text: clean(p.text), time: timestamps ? clock(p.startWall) : '', speaker: p.speaker || null, aside: !!p.aside });
  }
  for (const g of pending) blocks.push({ type: 'gap', text: gapText(g) });
  return blocks;
}

/**
 * DocModel = { title, meta: [string], blocks: [...], stem, kind, createdAt }.
 * `stem` (a safe file name without extension), `kind` and `createdAt` are extras for the file writers.
 */
export async function buildDocModel(recId, opts = {}) {
  const { includeNotes = true, includeTranscript = true } = opts;
  const timestamps = opts.timestamps ?? (getSetting('includeTimestamps') !== false);

  const rec = await getRecording(recId);
  if (!rec) throw new UserError('That recording could not be found. It may have been deleted.');

  const notes = includeNotes ? await getNotes(recId) : null;

  let paragraphs = [];
  try {
    paragraphs = await loadParagraphs(recId, opts);
  } catch (err) {
    // Notes on their own do not need the transcript (it only adds clock times to quotes and verses).
    if (includeTranscript) {
      throw new UserError('The transcript could not be opened. Reload the app and try again.', { cause: err });
    }
  }
  const paraById = new Map(paragraphs.map((p) => [p.id, p]));

  const kind = notes?.kind || rec.kind || 'other';
  // A name the person typed always wins. A name the app made up ("Sermon, Jan 3, 10:30 AM") gives way to
  // the title the notes AI wrote, otherwise that title would never be seen: every recording gets a name.
  const recTitle = clean(rec.title);
  const aiTitle = notes?.generated_by === 'ai' ? clean(notes.title) : '';
  const title = (aiTitle && (!recTitle || AUTO_TITLE.test(recTitle))) ? aiTitle : (recTitle || clean(notes?.title) || 'Recording');
  const lengthMs = rec.audioMs || rec.elapsedMs || 0;
  const meta = [
    `${formatDate(rec.createdAt)}, ${clock(rec.createdAt)}`,
    lengthMs ? formatDurationWords(lengthMs) : '',
    KIND_LABEL[kind] || KIND_LABEL.other,
  ].filter(Boolean);

  const blocks = [];
  if (notes) blocks.push(...notesBlocks(notes, kind, paraById, timestamps));
  if (includeTranscript) {
    const gaps = [...(rec.gaps || []), ...(paragraphs.length ? await unreadableGaps(recId) : [])];
    blocks.push(...transcriptBlocks(paragraphs, notes, gaps, timestamps));
  }

  return { title, meta, blocks, stem: fileStem(title, rec.createdAt), kind, createdAt: rec.createdAt };
}

/** Exports need something to print. Thrown as a UserError so the UI can show it as is. */
export function assertHasContent(model) {
  if (!model.blocks.length) {
    throw new UserError('There is nothing to export yet. Transcribe this recording first, then try again.');
  }
  return model;
}

const blockChars = (b) => (b.items ? b.items.reduce((n, s) => n + s.length, 0) : (b.text || '').length);

/**
 * Splits a very long model into several, each under maxChars, cutting only between blocks and preferring to
 * start a part at a topic heading. Google Docs refuses documents over about a million characters.
 */
export function splitDocModel(model, maxChars) {
  const total = model.blocks.reduce((n, b) => n + blockChars(b), 0);
  if (total <= maxChars) return [model];

  const parts = [];
  let cur = [], size = 0;
  for (const b of model.blocks) {
    const n = blockChars(b);
    const nearlyFull = size > maxChars * 0.85 && (b.type === 'h2' || b.type === 'h3');
    if (cur.length && (size + n > maxChars || nearlyFull)) { parts.push(cur); cur = []; size = 0; }
    cur.push(b);
    size += n;
  }
  if (cur.length) parts.push(cur);

  return parts.map((blocks, i) => ({
    ...model,
    title: `${model.title} (part ${i + 1} of ${parts.length})`,
    stem: `${model.stem}_part-${i + 1}`,
    // Later parts start mid-transcript, so say what they are.
    blocks: i === 0 || blocks[0].type === 'h2' ? blocks : [{ type: 'h2', text: 'Transcript, continued' }, ...blocks],
  }));
}
