// Checks and repairs what an AI model returns before it is stored or shown.
//
// The transcript is the record, so nothing here trusts the model: paragraph ids must exist, topics must cover the
// transcript exactly once, and a quote survives only if it is word for word in the paragraph it points at.
// Everything in this file is pure (no storage, no network) so it can be tested directly.
import { normaliseRef } from './scripture.js';

export const CAPS = {
  topics: 240, keyPoints: 24, decisions: 24, actionItems: 40,
  mainPoints: 16, quotes: 12, scriptureRefs: 80, paraIdsPerItem: 6,
  title: 140, text: 600,
};

/** Thrown when the model's answer cannot be read as JSON at all. The caller asks the model once more. */
export class NotesParseError extends Error {
  constructor(message) { super(message); this.name = 'NotesParseError'; }
}

/**
 * Reads JSON from a model answer that may be wrapped in a code fence or in a sentence of commentary.
 * Returns a plain object or throws NotesParseError.
 */
export function parseJsonLoose(text) {
  if (text && typeof text === 'object' && !Array.isArray(text)) return text;
  let s = String(text ?? '').trim().replace(/^\uFEFF/, '');
  const tryParse = (str) => { try { return JSON.parse(str); } catch { return undefined; } };
  const isObj = (v) => v && typeof v === 'object' && !Array.isArray(v);

  let v = tryParse(s);
  if (isObj(v)) return v;
  // ```json ... ```
  const fence = s.match(/```(?:json|JSON)?\s*([\s\S]*?)```/);
  if (fence) { v = tryParse(fence[1].trim()); if (isObj(v)) return v; s = fence[1].trim(); }
  // Outermost braces: drops "Here are the notes:" before and any sign-off after.
  const first = s.indexOf('{'), last = s.lastIndexOf('}');
  if (first !== -1 && last > first) {
    v = tryParse(s.slice(first, last + 1));
    if (isObj(v)) return v;
  }
  throw new NotesParseError('The answer was not valid JSON.');
}

const NOTE_KEYS = ['title', 'summary', 'topics', 'key_points', 'decisions', 'action_items', 'sermon'];
const hasNoteKeys = (v) => !!v && typeof v === 'object' && !Array.isArray(v) && NOTE_KEYS.some((k) => k in v);

/**
 * The notes object inside a model's JSON answer, or null when the answer holds no notes at all.
 * Weaker models in JSON mode sometimes wrap the notes under one key ({"notes": {...}}) or answer with some
 * other object (an error, an apology). Without this check every field would quietly fall back to its default
 * and empty notes would be stored as a success.
 */
export function unwrapNotes(raw) {
  if (hasNoteKeys(raw)) return raw;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const inner = Object.values(raw).filter(hasNoteKeys);
  return inner.length === 1 ? inner[0] : null;
}

const str = (v, max = CAPS.text) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const arr = (v) => (Array.isArray(v) ? v : []);

/** "p42", "[P0042]" and 42 all mean P0042. Returns the real id, or null when there is no such paragraph. */
export function resolveParaId(raw, idSet) {
  if (raw === null || raw === undefined) return null;
  const s = String(raw).trim().replace(/^\[|\]$/g, '').toUpperCase();
  if (idSet.has(s)) return s;
  const m = s.match(/^P?\s*0*(\d+)$/);
  if (!m) return null;
  const id = 'P' + m[1].padStart(4, '0');
  return idSet.has(id) ? id : null;
}

/** Keeps only ids that exist, in the order given, without repeats. */
export function cleanParaIds(ids, idSet, max = CAPS.paraIdsPerItem) {
  const out = [];
  for (const raw of arr(typeof ids === 'string' ? ids.split(/[,\s]+/) : ids)) {
    const id = resolveParaId(raw, idSet);
    if (id && !out.includes(id)) out.push(id);
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Makes topics cover every paragraph, in order, exactly once.
 * A topic is trusted only for where it starts. Each one then runs until the next one begins, which removes gaps
 * and overlaps in one pass; the first is pulled back to the first paragraph and the last runs to the end.
 * paraIds is the ordered list of ids the topics must cover.
 */
export function repairTopics(topics, paraIds, fallbackTitle = 'Transcript') {
  if (!paraIds.length) return [];
  const idSet = new Set(paraIds);
  const pos = new Map(paraIds.map((id, i) => [id, i]));
  const starts = [];
  for (const t of arr(topics)) {
    if (!t || typeof t !== 'object') continue;
    // A topic whose start is unknown can still be placed by its end; one with neither is dropped.
    const id = resolveParaId(t.start_para, idSet) ?? resolveParaId(t.end_para, idSet);
    if (!id) continue;
    starts.push({ title: str(t.title, CAPS.title), at: pos.get(id) });
  }
  // Stable sort keeps the model's order for topics that claim the same start; the first one wins.
  starts.sort((a, b) => a.at - b.at);
  const kept = [];
  for (const s of starts) {
    if (kept.length && kept[kept.length - 1].at === s.at) continue;
    kept.push(s);
    if (kept.length >= CAPS.topics) break;
  }
  if (!kept.length) kept.push({ title: fallbackTitle, at: 0 });
  kept[0].at = 0;
  return kept.map((s, i) => ({
    title: s.title || (kept.length === 1 ? fallbackTitle : `Section ${i + 1}`),
    start_para: paraIds[s.at],
    end_para: paraIds[i + 1 < kept.length ? kept[i + 1].at - 1 : paraIds.length - 1],
  }));
}

function cleanPoints(list, idSet, max) {
  const out = [];
  for (const it of arr(list)) {
    const text = str(typeof it === 'string' ? it : it?.text);
    if (!text) continue;
    out.push({ text, para_ids: cleanParaIds(it?.para_ids, idSet) });
    if (out.length >= max) break;
  }
  return out;
}

function cleanActions(list, idSet) {
  const out = [];
  for (const it of arr(list)) {
    const task = str(typeof it === 'string' ? it : (it?.task ?? it?.text));
    if (!task) continue;
    out.push({ task, owner: str(it?.owner, 80), due: str(it?.due, 80), para_ids: cleanParaIds(it?.para_ids, idSet) });
    if (out.length >= CAPS.actionItems) break;
  }
  return out;
}

const QUOTE_MARKS = /^["'\u2018\u2019\u201C\u201D\s]+|["'\u2018\u2019\u201C\u201D\s]+$/g;

/**
 * Finds `quote` inside `paragraphText` and returns the paragraph's own characters, or null.
 * An exact match is tried first. After that only differences in spacing are forgiven, and what comes back is
 * still cut from the paragraph, so a stored quote is always a true substring.
 */
export function exactQuote(quote, paragraphText) {
  if (!quote || !paragraphText) return null;
  if (paragraphText.includes(quote)) return quote;
  const words = quote.split(/\s+/).filter(Boolean);
  if (!words.length) return null;
  const esc = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = paragraphText.match(new RegExp(words.map(esc).join('\\s+')));
  return m ? m[0] : null;
}

/** Drops every quote that is not word for word in a paragraph. paragraphs: Paragraph[]. */
export function cleanQuotes(quotes, paragraphs, max = CAPS.quotes) {
  const byId = new Map(paragraphs.map((p) => [p.id, p]));
  const idSet = new Set(byId.keys());
  const out = [];
  const seen = new Set();
  for (const q of arr(quotes)) {
    const wanted = (typeof q?.text === 'string' ? q.text : '').replace(QUOTE_MARKS, '');
    if (wanted.split(/\s+/).filter(Boolean).length < 3) continue;   // too short to be a quote worth keeping
    let id = resolveParaId(q?.para_id, idSet);
    let text = id ? exactQuote(wanted, byId.get(id).text) : null;
    if (!text) {
      // Right words, wrong paragraph number: accept it if the words are really there somewhere.
      for (const p of paragraphs) {
        const hit = exactQuote(wanted, p.text);
        if (hit) { id = p.id; text = hit; break; }
      }
    }
    if (!text || seen.has(id + '|' + text)) continue;
    seen.add(id + '|' + text);
    out.push({ para_id: id, text });
    if (out.length >= max) break;
  }
  return out;
}

/** Drops scripture references whose paragraph does not exist; tidies the reference text. */
export function cleanScriptureRefs(refs, idSet, max = CAPS.scriptureRefs) {
  const out = [];
  const seen = new Set();
  for (const r of arr(refs)) {
    const id = resolveParaId(r?.para_id, idSet);
    const ref = normaliseRef(str(typeof r === 'string' ? '' : r?.ref, 80));
    if (!id || !ref || seen.has(ref + '|' + id)) continue;
    seen.add(ref + '|' + id);
    out.push({ ref, para_id: id });
    if (out.length >= max) break;
  }
  return out;
}

/**
 * Turns a model's answer into the stored StructuredNotes fields (everything except generated_by, backend, model).
 * paragraphs: the Paragraph[] the model was shown. coverTopics:false skips topic repair (used for the combined
 * answer of a long recording, whose topics come from the parts instead).
 */
export function validateNotes(raw, paragraphs, { kind = 'other', fallbackTitle = 'Recording', coverTopics = true } = {}) {
  const r = unwrapNotes(raw) || {};
  const paraIds = paragraphs.map((p) => p.id);
  const idSet = new Set(paraIds);
  const title = str(r.title, CAPS.title) || fallbackTitle;
  const notes = {
    kind,
    title,
    summary: typeof r.summary === 'string' ? r.summary.trim().slice(0, 6000) : '',
    topics: coverTopics ? repairTopics(r.topics, paraIds, title) : [],
    key_points: cleanPoints(r.key_points, idSet, CAPS.keyPoints),
    decisions: cleanPoints(r.decisions, idSet, CAPS.decisions),
    action_items: cleanActions(r.action_items, idSet),
    sermon: null,
  };
  if (kind === 'sermon') {
    const s = r.sermon && typeof r.sermon === 'object' ? r.sermon : {};
    notes.sermon = {
      scripture_refs: cleanScriptureRefs(s.scripture_refs, idSet),
      main_points: cleanPoints(s.main_points, idSet, CAPS.mainPoints),
      quotes: cleanQuotes(s.quotes, paragraphs),
    };
  }
  return notes;
}

/** True when topics cover paraIds in order with no gap and no overlap. Used by tests and as a last check. */
export function topicsCoverAll(topics, paraIds) {
  if (!paraIds.length) return topics.length === 0;
  const pos = new Map(paraIds.map((id, i) => [id, i]));
  let next = 0;
  for (const t of topics) {
    const a = pos.get(t.start_para), b = pos.get(t.end_para);
    if (a === undefined || b === undefined || a !== next || b < a) return false;
    next = b + 1;
  }
  return next === paraIds.length;
}
