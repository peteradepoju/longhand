// Finds Bible references in transcript text without any AI, so sermon notes work with no key and offline.
//
// The hard part is speech: a transcript says "Hebrews chapter six verse nineteen" or "John three sixteen" as often
// as "John 3:16", and ordinary words ("mark", "job", "acts", "numbers") are also book names. So a book name alone
// never counts. It must be followed by a chapter, and the weaker the book name, the stronger the rest must be.

// kind: 's' = unmistakable book name, 'n' = also a common first name, 'w' = also an ordinary English word.
// [canonical, chapters, kind, full names, abbreviations]
const SINGLE = [
  ['Genesis', 50, 's', ['genesis'], ['gen', 'gn']],
  ['Exodus', 40, 's', ['exodus'], ['exod', 'exo', 'ex']],
  ['Leviticus', 27, 's', ['leviticus'], ['lev', 'lv']],
  ['Numbers', 36, 'w', ['numbers'], ['num', 'nm']],
  ['Deuteronomy', 34, 's', ['deuteronomy'], ['deut', 'dt']],
  ['Joshua', 24, 'n', ['joshua'], ['josh', 'jos']],
  ['Judges', 21, 'w', ['judges'], ['judg', 'jdg', 'jgs']],
  ['Ruth', 4, 'n', ['ruth'], ['rth']],
  ['Ezra', 10, 'n', ['ezra'], ['ezr']],
  ['Nehemiah', 13, 's', ['nehemiah'], ['neh']],
  ['Esther', 10, 'n', ['esther'], ['esth', 'est']],
  ['Job', 42, 'w', ['job'], ['jb']],
  ['Psalm', 150, 's', ['psalms', 'psalm'], ['psa', 'pss', 'ps']],
  ['Proverbs', 31, 's', ['proverbs'], ['prov', 'prv']],
  ['Ecclesiastes', 12, 's', ['ecclesiastes'], ['eccles', 'eccl', 'ecc']],
  ['Song of Solomon', 8, 's', ['song of solomon', 'song of songs', 'canticles'], ['song', 'sos']],
  ['Isaiah', 66, 'n', ['isaiah'], ['isa']],
  ['Jeremiah', 52, 'n', ['jeremiah'], ['jer']],
  ['Lamentations', 5, 's', ['lamentations'], ['lam']],
  ['Ezekiel', 48, 's', ['ezekiel'], ['ezek', 'ezk']],
  ['Daniel', 12, 'n', ['daniel'], ['dan', 'dn']],
  ['Hosea', 14, 's', ['hosea'], ['hos']],
  ['Joel', 3, 'n', ['joel'], ['jl']],
  ['Amos', 9, 'n', ['amos'], []],
  ['Obadiah', 1, 's', ['obadiah'], ['obad']],
  ['Jonah', 4, 'n', ['jonah'], ['jon']],
  ['Micah', 7, 'n', ['micah'], ['mic']],
  ['Nahum', 3, 's', ['nahum'], ['nah']],
  ['Habakkuk', 3, 's', ['habakkuk'], ['hab']],
  ['Zephaniah', 3, 's', ['zephaniah'], ['zeph', 'zep']],
  ['Haggai', 2, 's', ['haggai'], ['hag']],
  ['Zechariah', 14, 's', ['zechariah'], ['zech', 'zec']],
  ['Malachi', 4, 's', ['malachi'], ['mal']],
  ['Matthew', 28, 'n', ['matthew'], ['matt', 'mt']],
  ['Mark', 16, 'w', ['mark'], ['mk', 'mrk']],
  ['Luke', 24, 'n', ['luke'], ['lk']],
  ['John', 21, 'n', ['john'], ['jn', 'jhn']],
  ['Acts', 28, 'w', ['acts'], []],
  ['Romans', 16, 's', ['romans'], ['rom']],
  ['Galatians', 6, 's', ['galatians'], ['gal']],
  ['Ephesians', 6, 's', ['ephesians'], ['eph', 'ephes']],
  ['Philippians', 4, 's', ['philippians'], ['phil', 'php']],
  ['Colossians', 4, 's', ['colossians'], ['col']],
  ['Titus', 3, 'n', ['titus'], ['tit']],
  ['Philemon', 1, 's', ['philemon'], ['philem', 'phlm', 'phm']],
  ['Hebrews', 13, 's', ['hebrews'], ['heb']],
  ['James', 5, 'n', ['james'], ['jas']],
  ['Jude', 1, 'n', ['jude'], []],
  ['Revelation', 22, 's', ['revelation', 'revelations'], ['rev']],
];

// Books that take a number in front. [base name, chapters per number, full names, abbreviations]
const NUMBERED = [
  ['Samuel', [31, 24], ['samuel'], ['sam']],
  ['Kings', [22, 25], ['kings'], ['kgs']],
  ['Chronicles', [29, 36], ['chronicles'], ['chron', 'chr']],
  ['Corinthians', [16, 13], ['corinthians'], ['cor']],
  ['Thessalonians', [5, 3], ['thessalonians'], ['thess', 'thes']],
  ['Timothy', [6, 4], ['timothy'], ['tim']],
  ['Peter', [5, 3], ['peter'], ['pet']],
  ['John', [5, 1, 1], ['john'], ['jn', 'jhn']],
];

/** Canonical names of all 66 books, in Bible order is not needed here; exported for tests. */
export const BOOK_NAMES = [
  ...SINGLE.map((b) => b[0]),
  ...NUMBERED.flatMap((b) => b[1].map((_, i) => `${i + 1} ${b[0]}`)),
];

const singleByAlias = new Map();    // alias -> { name, chapters, kind, abbr }
const numberedByAlias = new Map();  // alias -> { base, chapters: [], abbr }
for (const [name, chapters, kind, names, abbrs] of SINGLE) {
  for (const a of names) singleByAlias.set(a, { name, chapters, kind, abbr: false });
  for (const a of abbrs) singleByAlias.set(a, { name, chapters, kind, abbr: true });
}
for (const [base, chapters, names, abbrs] of NUMBERED) {
  for (const a of names) numberedByAlias.set(a, { base, chapters, abbr: false });
  for (const a of abbrs) numberedByAlias.set(a, { base, chapters, abbr: true });
}

// Longest alias first so "song of solomon" wins over "song" and "psalms" over "ps".
const ALIASES = [...new Set([...singleByAlias.keys(), ...numberedByAlias.keys()])].sort((a, b) => b.length - a.length);
const BOOK_ALT = ALIASES.map((a) => a.replace(/ /g, '\\s+')).join('|');
const PREFIX_ALT = '1st|2nd|3rd|first|second|third|iii|ii|i|[123]';
const BOOK_RE = new RegExp(`(?:(${PREFIX_ALT})\\s+)?(${BOOK_ALT})(?![A-Za-z])`, 'gi');
const BOOK_AHEAD_RE = new RegExp(`\\s+(?:(?:${PREFIX_ALT})\\s+)?(?:${BOOK_ALT})(?![A-Za-z])`, 'iy');
const PREFIX_VALUE = { '1': 1, '2': 2, '3': 3, '1st': 1, '2nd': 2, '3rd': 3, first: 1, second: 2, third: 3, i: 1, ii: 2, iii: 3 };

// ---------- numbers, as digits or as words ----------

const UNITS = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
const TEENS = ['ten', 'eleven', 'twelve', 'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen'];
const TENS = ['twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety'];
const WORD_VALUE = {};
UNITS.forEach((w, i) => { WORD_VALUE[w] = i + 1; });
TEENS.forEach((w, i) => { WORD_VALUE[w] = i + 10; });
TENS.forEach((w, i) => { WORD_VALUE[w] = (i + 2) * 10; });
const U = UNITS.join('|'), T = TEENS.join('|'), X = TENS.join('|');
const SMALL = `(?:(?:${X})(?:[-\\s](?:${U}))?|(?:${T})|(?:${U}))`;
// Tens and teens are tried before units so "sixteen" is never read as "six".
const SPOKEN_RE = new RegExp(`(?:(?:(?:one|a)\\s+)?hundred(?:\\s+and)?(?:\\s+${SMALL})?|${SMALL})(?![A-Za-z])`, 'iy');
const DIGITS_RE = /(\d{1,3})(?![\dA-Za-z])/y;

function at(re, text, pos) {
  re.lastIndex = pos;
  const m = re.exec(text);
  return m ? { m, end: re.lastIndex } : null;
}

function spokenValue(s) {
  let total = 0;
  for (const tok of s.toLowerCase().split(/[\s-]+/)) {
    if (tok === 'hundred') total = (total || 1) * 100;
    else if (tok in WORD_VALUE) total += WORD_VALUE[tok];
  }
  return total;
}

function readDigits(text, pos) {
  const r = at(DIGITS_RE, text, pos);
  if (!r) return null;
  const raw = r.m[1];
  if (raw.length > 1 && raw[0] === '0') return null;                 // "5:05" is a time, not a verse
  const rest = text.slice(r.end, r.end + 5);
  if (/^\.\d/.test(rest) || /^,\d{3}(?!\d)/.test(rest) || rest[0] === '%') return null;   // 3.5, 2,000, 5%
  const value = Number(raw);
  return value > 0 ? { value, end: r.end, spoken: false, raw } : null;
}

function readSpoken(text, pos) {
  const r = at(SPOKEN_RE, text, pos);
  if (!r) return null;
  const value = spokenValue(r.m[0]);
  return value > 0 ? { value, end: r.end, spoken: true, raw: r.m[0].toLowerCase() } : null;
}

const readNum = (text, pos) => readDigits(text, pos) || readSpoken(text, pos);

// ---------- the part after the book name ----------

const SEP_RE = /\.?,?\s+/y;
const CHAPTER_WORD_RE = /(?:the\s+)?(?:chapters?|chap\.|ch\.)\s+(?:number\s+)?/iy;
const COLON_RE = /\s?:\s?/y;
const VERSE_WORD_RE = /,?\s+(?:(?:and|from|at|in)\s+|(?:starting|beginning)\s+(?:at|in|with|from)\s+)?(?:verses?|vv?\.)\s+/iy;
const SPACE_RE = /,?\s+/y;
const DASH_RE = /\s?[-\u2013\u2014]\s?/y;
const THROUGH_RE = /\s+(?:to|through|thru)\s+(?:(?:verses?|chapters?)\s+)?/iy;
const LIST_RE = /(?:\s?,\s?(?:and\s+)?|\s+and\s+)(?:verses?\s+)?/iy;
const PSALM_OH_RE = new RegExp(`\\s+(?:oh|o)\\s+(${U})(?![A-Za-z])`, 'iy');
// A number followed by one of these is a quantity, not a chapter ("John three times", "Mark 5 items").
const QUANTITY_RE = /\s+(?:times?|years?|days?|weeks?|months?|hours?|minutes?|seconds?|people|percent|dollars?|cents?|of|or|more|others?|things?|items?|points?|ways?|kids|children|men|women|guys|o'?clock|thousand|hundred|million|billion)(?![A-Za-z])/iy;
const AMPM_RE = /\s?(?:a\.?m\.?|p\.?m\.?)(?![A-Za-z])/iy;
// Speech recognisers often write a spoken "three sixteen" as "3.16".
const DOT_PAIR_RE = /(\d{1,3})\.(\d{1,3})(?![\d%A-Za-z])/y;
// A chapter number alone after a name that is also a first name or an everyday word ("Mark 10 on your
// calendar", "Job 1 for us is...") only counts when the words around it point at the Bible.
const LEAD_IN_RE = /(?:\b(?:in|from|to|of|see|read|reads|reading|open|opening|turn|book|gospel)\s+|[(\[;:]\s*)$/i;
const FOLLOW_RE = /\s*(?:$|[.,;:!?)\]]|\s(?:says|said|tells|teaches|reads|talks|speaks|describes|records|gives|shows|begins|starts|opens|ends|where|when|is\s+(?:where|about|the|a|one)|we\s+(?:read|see|find)|it\s+says|jesus|paul|god)(?![A-Za-z]))/iy;

/**
 * Reads "chapter six verse nineteen", "3:16-18", "six nineteen", "23" ... starting right after a book name.
 * Returns null when no chapter follows. `form` says how strong the evidence is:
 * 'colon' | 'verseWord' | 'spokenPair' | 'bare' (chapter only).
 */
function parseTail(text, pos, isPsalm) {
  const sep = at(SEP_RE, text, pos);
  if (!sep) return null;
  let p = sep.end;
  let chapterWord = false;
  const cw = at(CHAPTER_WORD_RE, text, p);
  if (cw) { chapterWord = true; p = cw.end; }

  let ch = readNum(text, p);
  let dotVerse = null;
  if (!ch) {
    // "John 3.16": readDigits turned this down as a decimal number, but straight after a book name it is
    // chapter and verse.
    const dot = at(DOT_PAIR_RE, text, p);
    if (!dot || dot.m[1][0] === '0' || dot.m[2][0] === '0') return null;
    ch = { value: Number(dot.m[1]), end: p + dot.m[1].length, spoken: false, raw: dot.m[1] };
    dotVerse = { value: Number(dot.m[2]), end: dot.end, spoken: false, raw: dot.m[2] };
  }
  let chapter = ch.value;
  p = ch.end;

  // "Psalm one nineteen" and "Psalm one oh three" mean 119 and 103. Psalm 1 has six verses, so nothing is lost.
  if (isPsalm && ch.spoken && ch.raw === 'one') {
    const oh = at(PSALM_OH_RE, text, p);
    if (oh) { chapter = 100 + WORD_VALUE[oh.m[1].toLowerCase()]; p = oh.end; }
    else {
      const sp = at(SPACE_RE, text, p);
      const second = sp && readSpoken(text, sp.end);
      if (second && second.value >= 10 && second.value <= 50) { chapter = 100 + second.value; p = second.end; }
    }
  }

  const out = { chapter, chapterEnd: null, verses: [], crossTo: null, chapterWord, form: 'bare', spokenChapter: ch.spoken, rawChapter: ch.raw, end: p };

  // First verse.
  let v = null;
  if (dotVerse) {
    if (at(QUANTITY_RE, text, dotVerse.end) || at(AMPM_RE, text, dotVerse.end)) return null;   // "2.5 million"
    v = dotVerse; out.form = 'pair';
  }
  const colon = v ? null : at(COLON_RE, text, p);
  if (colon) {
    v = readDigits(text, colon.end);
    if (v) {
      if (at(AMPM_RE, text, v.end)) return null;       // "at 5:30 pm"
      out.form = 'colon';
    }
  }
  if (!v) {
    const vw = at(VERSE_WORD_RE, text, p);
    if (vw) { v = readNum(text, vw.end); if (v) out.form = 'verseWord'; }
  }
  if (!v && ch.spoken) {
    // "six nineteen": only said this way straight after a book name, which the caller has already matched.
    const sp = at(SPACE_RE, text, p);
    const second = sp && readSpoken(text, sp.end);
    if (second && !at(QUANTITY_RE, text, second.end)) { v = second; out.form = 'spokenPair'; }
  }
  if (!v && !ch.spoken) {
    // "John 3 16", "Ephesians 2, 8": the same spoken pair, written in digits. Not when the second number is
    // the next chapter ("Matthew 5, 6 and 7"), a quantity, a time, or the start of another reference.
    const sp = at(SPACE_RE, text, p);
    const second = sp && readDigits(text, sp.end);
    if (second && second.value !== chapter + 1 && second.value <= MAX_VERSE && !at(QUANTITY_RE, text, second.end)
        && !at(AMPM_RE, text, second.end) && !at(COLON_RE, text, second.end) && !at(BOOK_AHEAD_RE, text, second.end)) {
      v = second; out.form = 'pair';
    }
  }

  if (!v) {
    // No verse. A chapter range is still possible: "Matthew 5-7", "Matthew chapters five through seven".
    const dash = !ch.spoken && at(DASH_RE, text, p);
    const thr = chapterWord && at(THROUGH_RE, text, p);
    const to = dash ? readDigits(text, dash.end) : (thr ? readNum(text, thr.end) : null);
    if (to && to.value > chapter && !at(COLON_RE, text, to.end)) { out.chapterEnd = to.value; out.end = to.end; }
    return out;
  }

  let seg = { from: v.value, to: v.value };
  out.verses.push(seg);
  p = v.end;

  for (let guard = 0; guard < 12; guard++) {
    // Range: "16-18", "one through five".
    const dash = at(DASH_RE, text, p);
    const thr = dash ? null : at(THROUGH_RE, text, p);
    if (dash || thr) {
      const to = dash ? readDigits(text, dash.end) : readNum(text, thr.end);
      if (to) {
        const crossColon = at(/:(\d{1,3})(?![\dA-Za-z])/y, text, to.end);
        if (crossColon && to.value > chapter) {       // "3:16-4:2", "1:1 to 2:3"
          out.crossTo = { chapter: to.value, verse: Number(crossColon.m[1]) };
          p = crossColon.end;
          break;
        }
        if (to.value > seg.to && !crossColon) { seg.to = to.value; p = to.end; continue; }
      }
      break;
    }
    // List: "16, 18", "verses one and two". The next number must go up and must not start another reference
    // ("John 3:16 and 2 Corinthians 5:17").
    const list = at(LIST_RE, text, p);
    if (list) {
      const next = readNum(text, list.end);
      if (next && next.value > seg.to && !at(BOOK_AHEAD_RE, text, next.end) && !at(COLON_RE, text, next.end)
          && !at(QUANTITY_RE, text, next.end)) {
        if (next.value === seg.to + 1) seg.to = next.value;
        else { seg = { from: next.value, to: next.value }; out.verses.push(seg); }
        p = next.end;
        continue;
      }
    }
    break;
  }
  out.end = p;
  return out;
}

const MAX_VERSE = 176;   // Psalm 119

/** "316" after a book with fewer chapters than that is 3:16 run together. Only when one reading is possible. */
function splitRun(raw, chapters) {
  if (!/^\d{3}$/.test(raw)) return null;
  const options = [];
  for (const k of [1, 2]) {
    const c = Number(raw.slice(0, k)), v = Number(raw.slice(k));
    if (c >= 1 && c <= chapters && raw[k] !== '0' && v >= 1 && v <= MAX_VERSE) options.push({ chapter: c, verse: v });
  }
  return options.length === 1 ? options[0] : null;
}

/** Applies the "how sure are we" rules and builds the canonical text, or returns null. */
function buildRef(book, tail, text, bookText, bookIndex = 0) {
  const capitalised = /^[A-Z]/.test(bookText);
  const { chapterWord } = tail;
  let { chapter, form } = tail;
  let verses = tail.verses;

  if (form === 'bare' && !chapterWord && !tail.spokenChapter && !tail.chapterEnd && chapter > book.chapters
      && capitalised && !book.abbr && book.kind !== 'w') {
    const run = splitRun(tail.rawChapter || '', book.chapters);
    if (run) { chapter = run.chapter; verses = [{ from: run.verse, to: run.verse }]; form = 'pair'; }
  }

  // Single-chapter books are cited by verse alone: "Jude 24" means Jude 1:24.
  if (book.chapters === 1 && chapter > 1 && form === 'bare' && !tail.chapterEnd) {
    verses = [{ from: chapter, to: chapter }];
    chapter = 1;
  }
  if (chapter < 1 || chapter > book.chapters) return null;
  if (tail.chapterEnd && tail.chapterEnd > book.chapters) return null;
  if (verses.some((s) => s.from < 1 || s.to > MAX_VERSE)) return null;
  if (tail.crossTo && (tail.crossTo.chapter > book.chapters || tail.crossTo.verse < 1 || tail.crossTo.verse > MAX_VERSE)) return null;

  const bare = form === 'bare';
  if (bare && at(QUANTITY_RE, text, tail.end)) return null;
  if (bare && !chapterWord && at(AMPM_RE, text, tail.end)) return null;

  if (!chapterWord) {
    if (book.abbr) {
      // Abbreviations are short and collide with ordinary words, so they need a capital and written digits.
      if (!capitalised || tail.spokenChapter) return null;
    } else if (book.kind === 'w') {
      // "mark", "job", "acts", "numbers": only as a proper noun, and a lone spoken number is not enough.
      if (!capitalised) return null;
      if (bare && tail.spokenChapter) return null;
    } else if (book.kind === 'n' || book.numbered) {
      // First names and numbered books: "John 3" yes, "i gave john three" no.
      if ((bare || form === 'spokenPair' || form === 'pair') && !capitalised) return null;
    }
    // "Mark 10 on your calendar", "Ruth 2 daughters came": a lone digit after an everyday name needs the
    // sentence around it to point at the Bible ("in Mark 10", "Mark 10 says", or the reference ends the phrase).
    if (bare && !tail.spokenChapter && !tail.chapterEnd && !book.numbered && (book.kind === 'w' || book.kind === 'n')
        && !LEAD_IN_RE.test(text.slice(Math.max(0, bookIndex - 24), bookIndex)) && !at(FOLLOW_RE, text, tail.end)) return null;
  }

  let ref = `${book.name} ${chapter}`;
  if (tail.chapterEnd) ref += `-${tail.chapterEnd}`;
  else if (verses.length) {
    ref += ':' + verses.map((s) => (s.to > s.from ? `${s.from}-${s.to}` : `${s.from}`)).join(', ');
    if (tail.crossTo) ref += `-${tail.crossTo.chapter}:${tail.crossTo.verse}`;
  }
  return ref;
}

/**
 * Finds Bible references in plain text.
 * "Hebrews chapter six verse nineteen" -> [{ ref: 'Hebrews 6:19', index: 0 }]
 * index is where the reference starts in `text`. References come back in the order they appear.
 */
export function findScriptureRefs(text) {
  const out = [];
  if (typeof text !== 'string' || !text) return out;
  BOOK_RE.lastIndex = 0;
  let m;
  while ((m = BOOK_RE.exec(text))) {
    const afterBook = BOOK_RE.lastIndex;
    const start = m.index;
    const before = start > 0 ? text[start - 1] : ' ';
    if (/[A-Za-z0-9]/.test(before)) continue;           // inside another word or number ("landmark", "12 Kings")

    const alias = m[2].toLowerCase().replace(/\s+/g, ' ');
    const bookStart = start + m[0].length - m[2].length;
    let prefix = m[1] || '';
    // Roman numerals only count in capitals, otherwise the pronoun in "i john" would make it 1 John.
    if (prefix && /^i+$/i.test(prefix) && prefix !== prefix.toUpperCase()) prefix = '';
    const n = prefix ? PREFIX_VALUE[prefix.toLowerCase()] : 0;

    const candidates = [];
    const numbered = numberedByAlias.get(alias);
    if (n && numbered && n <= numbered.chapters.length) {
      candidates.push({ book: { name: `${n} ${numbered.base}`, chapters: numbered.chapters[n - 1], kind: 's', abbr: numbered.abbr, numbered: true }, index: start });
    }
    const single = singleByAlias.get(alias);
    // Without a usable number in front, "John" is the gospel and "Peter" or "Kings" is nothing.
    if (single) candidates.push({ book: single, index: bookStart });
    if (!candidates.length) continue;

    const tail = parseTail(text, afterBook, single?.name === 'Psalm');
    if (!tail) continue;
    for (const c of candidates) {
      const ref = buildRef(c.book, tail, text, m[2], c.index);
      if (ref) {
        out.push({ ref, index: c.index });
        BOOK_RE.lastIndex = tail.end;     // do not re-read the numbers we just consumed as a new reference
        break;
      }
    }
  }
  return out;
}

/**
 * Tidies a reference written by an AI ("hebrews 6 : 19", "1st Cor 13:4") into the canonical form when it can
 * be parsed, and leaves it alone otherwise.
 */
export function normaliseRef(ref) {
  const s = String(ref ?? '').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  // Capitalise first so the strict rules for lower-case text do not reject a model's sloppy casing.
  const found = findScriptureRefs(s.replace(/\b[a-z]/g, (c) => c.toUpperCase()));
  return found.length === 1 && found[0].index === 0 ? found[0].ref : s;
}
