// Time mapping and paragraph building. Pure functions: no storage, no network, safe to unit test.
import { cleanText, splitSentences, endsSentence, countWords } from './text.js';

/**
 * Wall-clock ms for a point tSeconds into a segment's audio.
 * A segment's audio is shorter than the real time it covers whenever silence was skipped or recording was
 * paused, so each resume adds a { t, wall } entry. The last entry at or before tSeconds is the one that applies.
 */
export function wallAt(segmentMeta, tSeconds) {
  const t = Number.isFinite(tSeconds) ? Math.max(0, tSeconds) : 0;
  const timeline = Array.isArray(segmentMeta?.timeline) && segmentMeta.timeline.length
    ? segmentMeta.timeline
    : [{ t: 0, wall: segmentMeta?.startWall ?? 0 }];
  // The entry with the largest t that is not after the point; before the first entry, the earliest one.
  let entry = null, earliest = timeline[0];
  for (const e of timeline) {
    if (e.t < earliest.t) earliest = e;
    if (e.t <= t && (!entry || e.t >= entry.t)) entry = e;
  }
  if (!entry) entry = earliest;
  return Math.round(entry.wall + Math.max(0, t - entry.t) * 1000);
}

/**
 * Start and end wall-clock for a stretch of audio. The end is taken a hair before `end` so that a stretch which
 * stops exactly where silence was skipped does not borrow the wall-clock time from after the gap.
 */
export function wallRange(segmentMeta, start, end) {
  const s = Math.max(0, start || 0);
  const e = Math.max(s, end || 0);
  const startWall = wallAt(segmentMeta, s);
  const endWall = e > s ? wallAt(segmentMeta, Math.max(s, e - 0.001)) + 1 : startWall;
  return { startWall, endWall: Math.max(startWall, endWall) };
}

/** Length of a segment's audio in seconds, from what the recorder measured. */
export function segmentSeconds(segmentMeta) {
  const ms = Number(segmentMeta?.audioMs);
  if (Number.isFinite(ms) && ms > 0) return ms / 1000;
  const span = (segmentMeta?.endWall ?? 0) - (segmentMeta?.startWall ?? 0);
  return span > 0 ? span / 1000 : 0;
}

/**
 * Turn one block of text that covers [start, end] seconds into sentence-sized pieces, with each sentence's
 * time estimated from its position in the text. Used when a provider returns words but no times.
 */
export function sentencesWithTimes(text, start, end) {
  const clean = cleanText(text);
  const parts = splitSentences(clean);
  const total = clean.length || 1;
  const span = Math.max(0, end - start);
  return parts.map((p) => ({
    text: p.text,
    start: start + span * (p.from / total),
    end: start + span * (p.to / total),
  }));
}

const PAUSE_MS = 2000;       // a silence longer than this starts a new paragraph
const TARGET_WORDS = 90;     // after this many words, break at the next sentence end
const HARD_WORDS = 220;      // unpunctuated speech still gets a break eventually

const paraId = (n) => 'P' + String(n).padStart(4, '0');

/**
 * The voice doing most of the talking in each part of the recording.
 *
 * In a sermon recorded from the pews, the preacher is on the public address system for most of the hour and
 * the people nearby speak in bursts, so "who talked longest" picks out the preacher reliably. Talking time is
 * the measure rather than word count, because recognition drops words from a distant voice.
 *
 * It is worked out separately for each part, because the services that tell voices apart number them afresh in
 * every upload: "Speaker 1" in one part is not the same person as "Speaker 1" in the next.
 *
 * Returns nothing for a part with only one voice in it, or none: there is no aside to find.
 */
function mainSpeakers(parts) {
  const main = new Map();
  for (const part of parts) {
    const spoken = new Map();
    for (const item of part.items || []) {
      const speaker = item?.speaker;
      if (!speaker || !cleanText(item?.text)) continue;
      const startWall = Number(item.startWall) || 0;
      const ms = Math.max(0, (Number(item.endWall) || startWall) - startWall);
      spoken.set(speaker, (spoken.get(speaker) || 0) + ms);
    }
    if (spoken.size < 2) continue;
    let top = null, best = -1;
    // Sorted first so that two voices with exactly equal time always give the same answer.
    for (const speaker of [...spoken.keys()].sort()) {
      const ms = spoken.get(speaker);
      if (ms > best) { best = ms; top = speaker; }
    }
    main.set(part.segIdx ?? 0, top);
  }
  return main;
}


/**
 * Merge transcript items into readable paragraphs. Deterministic: the same stored parts always give the same
 * paragraphs and ids, which is what lets notes refer to paragraphs by id.
 * A new paragraph starts on a pause over 2 s, on a speaker change, or after about 90 words at a sentence end.
 */
export function buildParagraphs(parts) {
  const ordered = [...(parts || [])].filter(Boolean).sort((a, b) => (a.segIdx ?? 0) - (b.segIdx ?? 0));
  const main = mainSpeakers(ordered);

  // Work at sentence granularity so a long item (a 25 s device piece, a provider that returns one block per
  // segment) can still be broken at a sentence end. Sentence times are interpolated inside the item.
  const units = [];
  for (const part of ordered) {
    for (const item of part.items || []) {
      const text = cleanText(item?.text);
      if (!text) continue;
      const startWall = Number(item.startWall) || 0;
      const endWall = Math.max(startWall, Number(item.endWall) || startWall);
      const speaker = item.speaker || null;
      // An aside is a labelled voice that is not the one doing most of the talking in this part. Unlabelled
      // text is never an aside: with a provider that does not tell voices apart there is nothing to go on.
      const aside = !!speaker && !!main.get(part.segIdx ?? 0) && speaker !== main.get(part.segIdx ?? 0);
      const sentences = splitSentences(text);
      if (sentences.length <= 1) { units.push({ startWall, endWall, text, speaker, aside }); continue; }
      const span = endWall - startWall;
      for (const s of sentences) {
        units.push({
          startWall: Math.round(startWall + span * (s.from / text.length)),
          endWall: Math.round(startWall + span * (s.to / text.length)),
          text: s.text, speaker, aside,
        });
      }
    }
  }

  // One voice for the whole recording (a sermon, a solo memo): the label adds nothing, so leave it out.
  const voices = new Set(units.map((u) => u.speaker).filter(Boolean));
  const showSpeakers = voices.size > 1;

  const paragraphs = [];
  let cur = null, words = 0;
  const flush = () => {
    if (!cur) return;
    paragraphs.push({ id: paraId(paragraphs.length + 1), startWall: cur.startWall, endWall: cur.endWall, text: cur.text, speaker: showSpeakers ? cur.speaker : null, aside: showSpeakers && !!cur.aside });
    cur = null; words = 0;
  };

  for (const u of units) {
    if (cur) {
      const pause = u.startWall - cur.endWall > PAUSE_MS;
      const speakerChange = showSpeakers && u.speaker !== cur.speaker;
      const longEnough = (words >= TARGET_WORDS && endsSentence(cur.text)) || words >= HARD_WORDS;
      if (pause || speakerChange || longEnough) flush();
    }
    if (!cur) {
      cur = { startWall: u.startWall, endWall: u.endWall, text: u.text, speaker: u.speaker, aside: u.aside };
    } else {
      cur.text += ' ' + u.text;
      cur.endWall = Math.max(cur.endWall, u.endWall);
    }
    words += countWords(u.text);
  }
  flush();
  return paragraphs;
}
