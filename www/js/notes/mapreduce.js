// Long recordings: split the transcript into blocks, take notes on each block, then combine the block notes.
// This file holds the pure parts (where to cut, how to join); index.js runs the requests.

export const countWords = (text) => (String(text || '').match(/\S+/g) || []).length;

/**
 * Splits paragraphs into blocks of about blockWords words, cutting at the longest pause near each ideal cut
 * point. A long pause is the most likely place for the subject to change, so topics are rarely cut in half.
 * Returns an array of paragraph arrays that together hold every paragraph once, in order.
 */
export function splitBlocks(paragraphs, blockWords) {
  const words = paragraphs.map((p) => countWords(p.text));
  const total = words.reduce((a, b) => a + b, 0);
  const n = Math.ceil(total / blockWords);
  if (n <= 1 || paragraphs.length < 2) return [paragraphs];

  // before[j] = words in paragraphs 0..j-1, so a cut "at j" puts paragraph j at the start of a new block.
  const before = new Array(paragraphs.length + 1).fill(0);
  for (let i = 0; i < paragraphs.length; i++) before[i + 1] = before[i] + words[i];

  const target = total / n;
  const slack = target * 0.15;
  const cuts = [];
  let prev = 0;
  for (let k = 1; k < n; k++) {
    const ideal = k * target;
    let best = -1, bestPause = -Infinity, nearest = -1, nearestDist = Infinity;
    for (let j = prev + 1; j < paragraphs.length; j++) {
      const dist = Math.abs(before[j] - ideal);
      if (dist < nearestDist) { nearestDist = dist; nearest = j; }
      if (before[j] > ideal + slack) break;
      if (dist > slack) continue;
      const pause = (paragraphs[j].startWall ?? 0) - (paragraphs[j - 1].endWall ?? 0);
      if (pause > bestPause) { bestPause = pause; best = j; }
    }
    const cut = best !== -1 ? best : nearest;   // no boundary in range (very long paragraphs): take the closest
    if (cut === -1) break;
    cuts.push(cut);
    prev = cut;
  }
  const blocks = [];
  let start = 0;
  for (const c of cuts) { blocks.push(paragraphs.slice(start, c)); start = c; }
  blocks.push(paragraphs.slice(start));
  return blocks.filter((b) => b.length);
}

/**
 * Joins the topics of consecutive blocks. Each block's topics already cover that block exactly, so the joined
 * list covers the whole transcript. A topic that simply continues across a block edge is stitched back together.
 */
export function joinTopics(blockNotes) {
  const out = [];
  for (const notes of blockNotes) {
    notes.topics.forEach((t, i) => {
      const last = out[out.length - 1];
      if (i === 0 && last && last.title.trim().toLowerCase() === t.title.trim().toLowerCase()) last.end_para = t.end_para;
      else out.push({ ...t });
    });
  }
  return out;
}

/** Concatenates one list from every block, dropping exact repeats. keyOf gives the identity of an item. */
export function concatUnique(lists, keyOf, max = Infinity) {
  const out = [];
  const seen = new Set();
  for (const list of lists) {
    for (const item of list || []) {
      const k = keyOf(item);
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(item);
      if (out.length >= max) return out;
    }
  }
  return out;
}
