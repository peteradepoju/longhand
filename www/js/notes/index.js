// Notes: turns a stored transcript into structured notes (summary, topics, action items, sermon notes).
// With an AI key it asks the chosen service; with none it falls back to Basic formatting, which needs no AI.
// The transcript itself is never changed: notes only point at its paragraphs.
import { getRecording, patchRecording, putNotes } from '../core/db.js';
import { getSetting } from '../core/settings.js';
import { bus } from '../core/events.js';
import { mapLimit, UserError } from '../core/util.js';
import { NOTES_BACKENDS, backendById, limitsFor } from './backends.js';
import { askForJson, checkKey } from './llm.js';
import { systemPrompt, userPrompt, reduceSystemPrompt, reduceUserPrompt } from './prompts.js';
import { validateNotes, repairTopics, topicsCoverAll, CAPS } from './validate.js';
import { buildBasicNotes } from './basic.js';
import { splitBlocks, joinTopics, concatUnique, countWords } from './mapreduce.js';
import { findScriptureRefs } from './scripture.js';

export { NOTES_BACKENDS, findScriptureRefs };

const KINDS = ['meeting', 'sermon', 'other'];
const AUTO_ORDER = ['anthropic', 'gemini', 'openai', 'groq', 'custom'];

const keyFor = (b) => getSetting(b.keySetting);
const savedModel = () => String(getSetting('notesModel') || '').trim();

/**
 * Which AI will write notes, from settings. 'auto' takes the first service that has a key, in the order
 * Claude, Gemini, OpenAI, Groq, custom. Returns { id, model }, or { id: 'basic' } when there is no key to use.
 */
export function resolveBackend() {
  const choice = getSetting('notesBackend') || 'auto';
  const model = savedModel();
  if (choice === 'basic') return { id: 'basic' };
  if (choice !== 'auto') {
    const b = backendById(choice);
    if (!b || !keyFor(b)) return { id: 'basic' };
    return { id: b.id, model: model || b.defaultModel };
  }
  for (const id of AUTO_ORDER) {
    const b = backendById(id);
    if (!keyFor(b)) continue;
    if (b.id === 'custom') {
      // A custom service also needs an address and a model name before it can be picked automatically.
      if (!getSetting('customBaseUrl') || !model) continue;
      return { id: b.id, model };
    }
    // The saved model name belongs to whichever service it was chosen for; do not send it to a different one.
    return { id: b.id, model: b.models.some((m) => m.id === model) ? model : b.defaultModel };
  }
  return { id: 'basic' };
}

/** Applies an explicit choice from the caller on top of settings. */
function pickBackend(backend, model) {
  if (!backend || backend === 'auto') {
    const r = resolveBackend();
    return r.id !== 'basic' && model ? { ...r, model } : r;
  }
  if (backend === 'basic') return { id: 'basic' };
  const b = backendById(backend);
  if (!b) throw new UserError('That AI service is not available. Choose another in Settings.');
  if (!keyFor(b)) return { id: 'basic' };
  const saved = savedModel();
  const savedFits = saved && (getSetting('notesBackend') === b.id || b.models.some((m) => m.id === saved));
  return { id: b.id, model: model || (savedFits ? saved : b.defaultModel) };
}

async function loadParagraphs(recId, test) {
  if (test?.paragraphs) return test.paragraphs;
  // Loaded only when needed: the transcription module is large and notes can be opened without it.
  let stt;
  try { stt = await import('../stt/index.js'); } catch (err) {
    throw new UserError('The transcript could not be opened. Reload the app and try again.', { cause: err });
  }
  return stt.getParagraphs(recId);
}

/**
 * For a sermon, with the setting on, leave out the voices that are not the preacher's.
 *
 * Someone recording from the pews picks up the people around them as well as the preacher. Those asides stay
 * in the transcript and stay on screen: this only keeps them out of the notes, so a neighbour's remark cannot
 * become a main point. It needs a transcription service that tells voices apart, which today means
 * ElevenLabs; with any other service nothing is marked as an aside and nothing is left out.
 *
 * If every paragraph would go, the whole transcript is used instead. That can happen in a short recording
 * where the preacher is barely on it, and empty notes would be worse than notes with an aside in them.
 */
function mainVoiceOnly(paragraphs, kind) {
  if (kind !== 'sermon' || !getSetting('mainVoiceOnly')) return paragraphs || [];
  const kept = (paragraphs || []).filter((p) => !p.aside);
  return kept.length ? kept : (paragraphs || []);
}

async function setStatus(recId, patch) {
  await patchRecording(recId, (r) => ({ notes: { status: 'none', backend: null, model: null, error: null, ...(r.notes || {}), ...patch, updatedAt: Date.now() } }));
  bus.emit('notes-changed', { recId });
}

async function store(recId, notes) {
  await putNotes(recId, notes);
  await setStatus(recId, { status: 'done', backend: notes.backend, model: notes.model, error: null });
}

const aborted = () => new DOMException('Aborted', 'AbortError');

/** Changes whenever the paragraph list does: how many, where each starts, how long each is. */
const fingerprint = (paragraphs) => (paragraphs || []).map((p) => `${p.id}:${p.startWall}:${p.text.length}`).join('|');

/** Short transcripts: one request. */
async function notesInOne({ rec, kind, paragraphs, chosen, label, onProgress, signal, retry }) {
  onProgress?.({ phase: 'notes', done: 0, total: 1, fraction: 0, message: `${label} is reading the transcript` });
  const raw = await askForJson({
    backendId: chosen.id, model: chosen.model, signal, retry,
    system: systemPrompt(kind), user: userPrompt({ rec, kind, paragraphs }),
  });
  onProgress?.({ phase: 'notes', done: 1, total: 1, fraction: 1, message: 'Notes are ready' });
  return validateNotes(raw, paragraphs, { kind, fallbackTitle: rec.title || 'Recording' });
}

/** Long transcripts: notes on each block, a few at a time, then one request that combines them. */
async function notesInParts({ rec, kind, paragraphs, chosen, label, limits, onProgress, signal, retry }) {
  const blocks = splitBlocks(paragraphs, limits.blockWords);
  const steps = blocks.length + 1;
  const results = new Array(blocks.length);
  let done = 0;
  onProgress?.({ phase: 'notes', done: 0, total: steps, fraction: 0, message: `${label} is reading the transcript in ${blocks.length} parts` });

  // If one part fails, stop the others instead of letting them spend the person's credit for nothing.
  const inner = new AbortController();
  const relay = () => inner.abort();
  if (signal?.aborted) throw aborted();
  signal?.addEventListener('abort', relay, { once: true });
  try {
    await mapLimit(blocks, limits.parallel, async (block, i) => {
      if (inner.signal.aborted) throw aborted();
      // Known only when the part before has already finished; it helps a topic carry across the cut.
      const prevTitle = results[i - 1]?.topics.at(-1)?.title || '';
      const raw = await askForJson({
        backendId: chosen.id, model: chosen.model, signal: inner.signal, retry,
        system: systemPrompt(kind),
        user: userPrompt({ rec, kind, paragraphs: block, part: { index: i + 1, total: blocks.length, prevTitle } }),
      });
      results[i] = validateNotes(raw, block, { kind, fallbackTitle: `Part ${i + 1}` });
      done++;
      onProgress?.({ phase: 'notes', done, total: steps, fraction: done / steps, message: `Read part ${done} of ${blocks.length}` });
    });
  } catch (err) {
    inner.abort();
    throw err;
  } finally {
    signal?.removeEventListener('abort', relay);
  }

  onProgress?.({ phase: 'combining', done, total: steps, fraction: done / steps, message: 'Putting the parts together' });
  const raw = await askForJson({
    backendId: chosen.id, model: chosen.model, signal, retry,
    system: reduceSystemPrompt(kind),
    user: reduceUserPrompt({ rec, kind, blocks: blocks.map((b, i) => ({ paragraphs: b, notes: results[i] })) }),
  });
  const notes = validateNotes(raw, paragraphs, { kind, fallbackTitle: rec.title || 'Recording', coverTopics: false });
  notes.topics = joinTopics(results);

  // The combining answer should carry every list, but if it comes back thin, nothing found in the parts is lost.
  const textKey = (x) => (x.text || x.task || '').toLowerCase();
  if (!notes.key_points.length) notes.key_points = concatUnique(results.map((r) => r.key_points), textKey, CAPS.keyPoints);
  if (!notes.decisions.length) notes.decisions = concatUnique(results.map((r) => r.decisions), textKey, CAPS.decisions);
  if (!notes.action_items.length) notes.action_items = concatUnique(results.map((r) => r.action_items), textKey, CAPS.actionItems);
  if (notes.sermon) {
    const parts = results.map((r) => r.sermon || { scripture_refs: [], main_points: [], quotes: [] });
    // References and quotes were checked against the transcript part by part, so they are joined, not re-asked.
    notes.sermon.scripture_refs = concatUnique(parts.map((s) => s.scripture_refs), (x) => `${x.ref}|${x.para_id}`, CAPS.scriptureRefs);
    if (!notes.sermon.main_points.length) notes.sermon.main_points = concatUnique(parts.map((s) => s.main_points), textKey, CAPS.mainPoints);
    if (!notes.sermon.quotes.length) notes.sermon.quotes = concatUnique(parts.map((s) => s.quotes), (x) => `${x.para_id}|${x.text}`, CAPS.quotes);
  }
  onProgress?.({ phase: 'combining', done: steps, total: steps, fraction: 1, message: 'Notes are ready' });
  return notes;
}

/**
 * Writes notes for a recording and stores them.
 * kind defaults to the recording's kind. backend and model default to settings (see resolveBackend).
 * onProgress({ phase: 'notes'|'combining', done, total, fraction, message }). signal cancels.
 * Returns StructuredNotes. With backend 'basic', or when no key is saved, returns Basic formatting.
 */
export async function generateNotes(recId, { kind, backend, model, onProgress, signal, _test } = {}) {
  const rec = await getRecording(recId);
  if (!rec) throw new UserError('That recording could not be found. It may have been deleted.');
  const k = KINDS.includes(kind) ? kind : (KINDS.includes(rec.kind) ? rec.kind : 'other');
  const chosen = pickBackend(backend, model);
  const paragraphs = mainVoiceOnly(await loadParagraphs(recId, _test), k);
  if (!paragraphs?.length) {
    throw new UserError('There is no transcript for this recording yet. Transcribe it first, then generate notes.');
  }

  if (chosen.id === 'basic') {
    const notes = buildBasicNotes(rec, paragraphs, k);
    await store(recId, notes);
    onProgress?.({ phase: 'notes', done: 1, total: 1, fraction: 1, message: 'Notes are ready' });
    return notes;
  }

  const label = backendById(chosen.id).label;
  const limits = limitsFor(chosen.id);
  const words = paragraphs.reduce((n, p) => n + countWords(p.text), 0);
  const args = { rec, kind: k, paragraphs, chosen, label, limits, onProgress, signal, retry: _test?.retry };
  const before = rec.notes || { status: 'none', backend: null, model: null, error: null };
  await setStatus(recId, { status: 'running', backend: chosen.id, model: chosen.model, error: null });
  try {
    const core = words > limits.singleWords ? await notesInParts(args) : await notesInOne(args);
    const ids = paragraphs.map((p) => p.id);
    // Last line of defence: whatever happened above, stored topics cover the transcript exactly once.
    if (!topicsCoverAll(core.topics, ids)) core.topics = repairTopics(core.topics, ids, core.title);
    const notes = { generated_by: 'ai', backend: chosen.id, model: chosen.model, ...core };
    // Notes point at paragraphs by number. If the transcript changed while the AI was reading it (a resumed
    // transcription finished a part), those numbers now belong to other paragraphs.
    if (!_test?.paragraphs && fingerprint(await loadParagraphs(recId)) !== fingerprint(paragraphs)) {
      throw new UserError('The transcript changed while the notes were being written, so they were not saved. Generate the notes again.', { code: 'transcript-changed' });
    }
    await store(recId, notes);
    return notes;
  } catch (err) {
    if (err?.name === 'AbortError') {
      // Cancelled by the person: put things back as they were, keeping any earlier notes.
      await setStatus(recId, { status: before.status === 'running' ? 'none' : before.status, backend: before.backend, model: before.model, error: before.error ?? null });
    } else {
      const message = err instanceof UserError ? err.message : 'Something went wrong while writing the notes. Please try again.';
      await setStatus(recId, { status: 'error', error: message });
    }
    throw err;
  }
}

/**
 * Notes with no AI, built the same way every time: sections titled by clock time and, for a sermon, the Bible
 * references found in the text. Does not store anything; generateNotes(recId, { backend: 'basic' }) stores.
 */
export async function basicNotes(recId, kind, { _test } = {}) {
  const rec = await getRecording(recId);
  if (!rec) throw new UserError('That recording could not be found. It may have been deleted.');
  const k = KINDS.includes(kind) ? kind : rec.kind;
  const paragraphs = mainVoiceOnly(await loadParagraphs(recId, _test), k);
  if (!paragraphs?.length) {
    throw new UserError('There is no transcript for this recording yet. Transcribe it first, then generate notes.');
  }
  return buildBasicNotes(rec, paragraphs, k);
}

/**
 * Checks that the saved key for a notes AI works. backend defaults to the one settings would use.
 * Resolves { ok: true } or throws UserError explaining the problem. Costs nothing: it only looks up the model.
 */
export async function testNotesKey(backend) {
  const id = !backend || backend === 'auto' ? resolveBackend().id : backend;
  if (id === 'basic') {
    throw new UserError(backend === 'basic'
      ? 'Basic formatting needs no key.'
      : 'No AI key is saved yet. Add one in Settings, then test it.');
  }
  const b = backendById(id);
  if (!b) throw new UserError('That AI service is not available. Choose another in Settings.');
  if (!keyFor(b)) throw new UserError(`Add your ${b.label} key in Settings first.`);
  const saved = savedModel();
  const savedFits = saved && (getSetting('notesBackend') === b.id || b.models.some((m) => m.id === saved));
  return checkKey({ backendId: b.id, model: savedFits ? saved : b.defaultModel });
}
