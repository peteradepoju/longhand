// Notes with no AI: the transcript split into timed sections, plus Bible references for sermons.
// Works offline, with no key, and gives the same result every time.
import { formatClock } from '../core/util.js';
import { findScriptureRefs } from './scripture.js';

const SECTION_MS = 10 * 60 * 1000;   // a new section about every ten minutes of speech
const LONG_GAP_MS = 3 * 60 * 1000;   // or after a break longer than three minutes

/** Topics titled by clock time, e.g. "10:30 AM to 10:41 AM", covering every paragraph in order. */
export function timeTopics(paragraphs) {
  const topics = [];
  let first = null, last = null;
  const close = () => {
    if (!first) return;
    // A section shorter than a minute would read "10:30 AM to 10:30 AM"; one time says the same thing.
    const from = formatClock(first.startWall), to = formatClock(last.endWall);
    topics.push({
      title: from === to ? from : `${from} to ${to}`,
      start_para: first.id,
      end_para: last.id,
    });
  };
  for (const p of paragraphs) {
    const newSection = first && (p.startWall - first.startWall >= SECTION_MS || p.startWall - last.endWall > LONG_GAP_MS);
    if (newSection) { close(); first = null; }
    if (!first) first = p;
    last = p;
  }
  close();
  return topics;
}

/** Every Bible reference with the paragraph it was spoken in, in order, each listed once per paragraph. */
export function scriptureRefsIn(paragraphs) {
  const out = [];
  for (const p of paragraphs) {
    const seen = new Set();
    for (const { ref } of findScriptureRefs(p.text || '')) {
      if (seen.has(ref)) continue;
      seen.add(ref);
      out.push({ ref, para_id: p.id });
    }
  }
  return out;
}

/** Pure: builds the StructuredNotes for "Basic formatting, no AI". */
export function buildBasicNotes(rec, paragraphs, kind) {
  const k = kind || rec?.kind || 'other';
  return {
    generated_by: 'basic',
    backend: 'basic',
    model: null,
    kind: k,
    title: String(rec?.title || '').trim() || 'Recording',
    summary: '',
    topics: timeTopics(paragraphs),
    key_points: [],
    decisions: [],
    action_items: [],
    sermon: k === 'sermon' ? { scripture_refs: scriptureRefsIn(paragraphs), main_points: [], quotes: [] } : null,
  };
}
