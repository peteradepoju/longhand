// PDF writer. Uses the vendored pdfmake with the standard Helvetica font that every PDF reader already has,
// so no font file is shipped or embedded and the text stays selectable and searchable.
import { APP_NAME, UserError } from '../core/util.js';
import { loadScript } from './save.js';
import { usesLetterPaper } from './docmodel.js';

const PDFMAKE_URL = new URL('../../vendor/pdfmake/pdfmake.min.js', import.meta.url).href;
const HELVETICA_URL = new URL('../../vendor/pdfmake/Helvetica.js', import.meta.url).href;

let ready = null;

async function loadPdfMake() {
  if (!ready) {
    ready = (async () => {
      // Order matters: Helvetica.js registers itself with the pdfMake global when it runs.
      await loadScript(PDFMAKE_URL);
      await loadScript(HELVETICA_URL);
      const pdfMake = globalThis.pdfMake;
      if (!pdfMake?.createPdf) throw new Error('pdfMake global missing');
      // The document is text only. Refuse every outside address so nothing in a transcript can ever make
      // the PDF writer fetch a picture or font from the network.
      pdfMake.setUrlAccessPolicy(() => false);
      return pdfMake;
    })().catch((err) => { ready = null; throw err; });
  }
  try { return await ready; } catch (err) {
    throw new UserError('The PDF export could not be loaded. Check your connection, reload the app and try again.', { cause: err });
  }
}

// The standard PDF fonts only cover the Windows-1252 character set. These are its characters above U+00FF.
const CP1252_EXTRA = new Set('\u20ac\u201a\u0192\u201e\u2026\u2020\u2021\u02c6\u2030\u0160\u2039\u0152\u017d\u2018\u2019\u201c\u201d\u2022\u2013\u2014\u02dc\u2122\u0161\u203a\u0153\u017e\u0178');
const SUBSTITUTES = { '\u2010': '-', '\u2011': '-', '\u2012': '-', '\u2015': '-', '\u2032': "'", '\u2033': '"', '\u2192': '->', '\u2190': '<-', '\u2713': 'x', '\u2212': '-', '\u0141': 'L', '\u0142': 'l', '\u0110': 'D', '\u0111': 'd', '\u0131': 'i' };

/** Replaces anything Helvetica cannot draw with its closest plain form, so no blank boxes appear in the PDF. */
export function pdfSafe(text) {
  let out = '';
  for (const ch of String(text ?? '')) {
    const code = ch.codePointAt(0);
    if (code === 0x09 || code === 0x0a) { out += ch; continue; }
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) continue;      // control characters
    if (code <= 0xff || CP1252_EXTRA.has(ch)) { out += ch; continue; }
    if (/\s/.test(ch)) { out += ' '; continue; }                       // thin and no-break spaces
    if (SUBSTITUTES[ch]) { out += SUBSTITUTES[ch]; continue; }
    // Accented letters outside the set: keep the base letter.
    const base = ch.normalize('NFKD').replace(/[\u0300-\u036f]/g, '');
    out += base && [...base].every((c) => c.codePointAt(0) <= 0xff) ? base : '?';
  }
  return out;
}

const GREY = '#666666';

export async function toPdfBlob(model) {
  const pdfMake = await loadPdfMake();
  const s = pdfSafe;

  const node = (b) => {
    switch (b.type) {
      case 'h1': case 'h2': case 'h3': return { text: s(b.text), style: b.type };
      case 'p': {
        const parts = [];
        if (b.time) parts.push({ text: s(b.time) + '  ', bold: true, color: GREY });
        if (b.speaker) parts.push({ text: s(b.speaker) + ': ', bold: true });
        parts.push({ text: s(b.text) });
        return { text: parts, style: 'p' };
      }
      case 'ul': return { ul: b.items.map(s), style: 'list' };
      case 'ol': return { ol: b.items.map(s), style: 'list' };
      case 'gap': return { text: s(b.text), style: 'gap' };
      default: return null;
    }
  };

  const styles = {
    h1: { fontSize: 20, bold: true, margin: [0, 0, 0, 6] },
    meta: { color: GREY, margin: [0, 0, 0, 14] },
    h2: { fontSize: 15, bold: true, margin: [0, 16, 0, 6] },
    h3: { fontSize: 12.5, bold: true, margin: [0, 12, 0, 5] },
    p: { margin: [0, 0, 0, 8] },
    list: { margin: [0, 0, 0, 8] },
    gap: { italics: true, color: GREY, margin: [0, 4, 0, 10] },
  };

  const content = [{ text: s(model.title), style: 'h1' }];
  if (model.meta.length) content.push({ text: s(model.meta.join('  ·  ')), style: 'meta' });

  for (let i = 0; i < model.blocks.length; i++) {
    const b = model.blocks[i];
    const next = model.blocks[i + 1];
    const isHeading = b.type === 'h2' || b.type === 'h3';
    // Keep a heading on the same page as the paragraph under it. Done by grouping rather than with
    // pdfmake's pageBreakBefore hook, which lays the whole document out again for every break it adds
    // and would be very slow on a day-long transcript.
    if (isHeading && next && (next.type === 'p' || next.type === 'gap')) {
      content.push({ stack: [node(b), node(next)], unbreakable: true });
      i++;
    } else {
      const n = node(b);
      if (n) content.push(n);
    }
  }

  // The space under the very last block is not wanted: when the text ends within a few points of the page
  // bottom, pdfmake would start a new page just to hold that empty space and the PDF would end on a blank page.
  let last = content[content.length - 1];
  if (last.stack) last = last.stack[last.stack.length - 1];
  const [left, top, right] = styles[last.style]?.margin || [0, 0, 0, 0];
  last.margin = [left, top, right, 0];

  const docDefinition = {
    info: { title: s(model.title), creator: APP_NAME, producer: APP_NAME },
    pageSize: usesLetterPaper() ? 'LETTER' : 'A4',
    pageMargins: [64, 64, 64, 64],
    defaultStyle: { font: 'Helvetica', fontSize: 11, lineHeight: 1.3 },
    styles,
    footer: (currentPage, pageCount) => ({
      text: `Page ${currentPage} of ${pageCount}`, alignment: 'center', fontSize: 9, color: GREY, margin: [0, 24, 0, 0],
    }),
    content,
  };

  try {
    return await pdfMake.createPdf(docDefinition).getBlob();
  } catch (err) {
    throw new UserError('The PDF could not be made. Try the Word export instead.', { cause: err });
  }
}
