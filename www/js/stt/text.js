// Text helpers shared by both engines: cleaning, hallucination filtering and sentence splitting.

/** Collapse whitespace and trim. Providers return leading spaces and stray newlines. */
export function cleanText(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim();
}

// Whisper-family models invent these lines when they are handed silence or room noise (they were trained on
// video subtitles). They are only dropped when they are the WHOLE text of an item, so a real "thank you for
// watching the kids" in the middle of a sentence is never touched.
const HALLUCINATED_LINES = new Set([
  'you',
  'thank you for watching',
  'thanks for watching',
  'thank you for watching and see you next time',
  'thanks for watching and see you next time',
  'thank you so much for watching',
  'thank you very much for watching',
  'thanks for watching and please subscribe',
  'thank you for watching please subscribe',
  'please subscribe',
  'please subscribe to my channel',
  'like and subscribe',
  'subtitles by the amaraorg community',
  'transcribed by otterai',
  'blank audio',
  'blankaudio',
]);

/** Lower-case, letters and digits only, single spaces. Used only to compare against the list above. */
function bare(s) {
  return s.toLowerCase().replace(/[^a-z0-9\s]/g, '').replace(/\s+/g, ' ').trim();
}

/**
 * True when text holds no words at all: empty, punctuation only, or a bracketed sound tag such as
 * "[BLANK_AUDIO]" or "(music)". Safe to apply to a single sentence cut out of a longer answer.
 */
export function isNoiseText(text) {
  const t = cleanText(text);
  if (!t) return true;
  if (!/[a-z0-9]/i.test(t)) return true;                        // "...", "♪", "-"
  return /^[\[(][^\])]*[\])]$/.test(t);                         // "[BLANK_AUDIO]", "(silence)"
}

/**
 * True when an item should be thrown away: no words (see isNoiseText), a known silence hallucination, or
 * flagged as non-speech by the model itself. meta carries Whisper's per-segment scores when the provider
 * returns them.
 * Only for text that is everything a model returned for a stretch of audio (a Whisper segment, a device
 * piece, a whole answer). Never for one sentence out of a passage: there a real "You." or "Please subscribe."
 * would be deleted.
 */
export function isJunkText(text, meta = {}) {
  const t = cleanText(text);
  if (isNoiseText(t)) return true;
  if (HALLUCINATED_LINES.has(bare(t))) return true;
  const { no_speech_prob: nsp, avg_logprob: lp } = meta;
  if (typeof nsp === 'number' && typeof lp === 'number' && nsp > 0.6 && lp < -1) return true;
  return false;
}

// A full stop after one of these is not the end of a sentence.
const ABBREVIATIONS = new Set(['mr', 'mrs', 'ms', 'dr', 'st', 'sr', 'jr', 'vs', 'etc', 'prof', 'rev', 'gen', 'vol', 'e.g', 'i.e']);

/**
 * Split text into sentences, keeping each sentence's character offsets so times can be interpolated.
 * Returns [{ text, from, to }] where from/to are offsets into the cleaned text. Never returns an empty list for
 * non-empty text. Avoids regex lookbehind on purpose (older Safari does not have it).
 */
export function splitSentences(text) {
  const t = cleanText(text);
  if (!t) return [];
  const out = [];
  const boundary = /[.!?\u2026]+["'\u201d\u2019)\]]*\s+/g;
  let from = 0, m;
  while ((m = boundary.exec(t))) {
    const end = m.index + m[0].length;          // start of the next sentence
    const upto = t.slice(from, m.index);
    const lastWord = (upto.split(' ').pop() || '').toLowerCase();
    const next = t[end] || '';
    // Not a sentence end: "Dr. Smith", an initial ("J. Smith"), or the next word starts in lower case.
    if (m[0].trim() === '.' && (ABBREVIATIONS.has(lastWord) || /^[a-hj-z]$/.test(lastWord))) continue;
    if (next && /[a-z]/.test(next)) continue;
    out.push({ text: t.slice(from, end).trim(), from, to: end });
    from = end;
  }
  if (from < t.length) out.push({ text: t.slice(from).trim(), from, to: t.length });
  return out;
}

export const endsSentence = (text) => /[.!?\u2026]["'\u201d\u2019)\]]*$/.test(text.trim());

export const countWords = (text) => { const t = text.trim(); return t ? t.split(/\s+/).length : 0; };
