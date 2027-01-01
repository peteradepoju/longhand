// Word (.docx) writer. Uses the vendored docx library, loaded only when a Word or Google Docs export is
// first asked for (it is over a megabyte).
import { APP_NAME, UserError } from '../core/util.js';
import { loadScript } from './save.js';
import { usesLetterPaper } from './docmodel.js';

export const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const DOCX_URL = new URL('../../vendor/docx/docx.iife.js', import.meta.url).href;

async function loadDocx() {
  if (!globalThis.docx) {
    try { await loadScript(DOCX_URL); } catch (err) {
      throw new UserError('The Word export could not be loaded. Check your connection, reload the app and try again.', { cause: err });
    }
  }
  if (!globalThis.docx) throw new UserError('The Word export could not be loaded. Reload the app and try again.');
  return globalThis.docx;
}

const GREY = '666666';

export async function toDocxBlob(model) {
  const d = await loadDocx();
  const { Document, Packer, Paragraph, TextRun, HeadingLevel, AlignmentType, LevelFormat, Footer, PageNumber } = d;

  const headings = { h1: HeadingLevel.HEADING_1, h2: HeadingLevel.HEADING_2, h3: HeadingLevel.HEADING_3 };
  const children = [new Paragraph({ heading: HeadingLevel.HEADING_1, children: [new TextRun(model.title)] })];
  if (model.meta.length) {
    children.push(new Paragraph({ spacing: { after: 240 }, children: [new TextRun({ text: model.meta.join('  ·  '), color: GREY })] }));
  }

  let numberedLists = 0;
  for (const b of model.blocks) {
    switch (b.type) {
      case 'h1': case 'h2': case 'h3':
        // keepNext stops a heading from being stranded at the bottom of a page.
        children.push(new Paragraph({ heading: headings[b.type], keepNext: true, children: [new TextRun(b.text)] }));
        break;
      case 'p': {
        const runs = [];
        if (b.time) runs.push(new TextRun({ text: b.time + '  ', bold: true, color: GREY }));
        if (b.speaker) runs.push(new TextRun({ text: b.speaker + ': ', bold: true }));
        runs.push(new TextRun(b.text));
        children.push(new Paragraph({ children: runs }));
        break;
      }
      case 'ul':
        for (const t of b.items) children.push(new Paragraph({ numbering: { reference: 'bullets', level: 0 }, children: [new TextRun(t)] }));
        break;
      case 'ol': {
        // Each numbered list gets its own instance, otherwise Word carries the count on from the list before.
        const instance = numberedLists++;
        for (const t of b.items) children.push(new Paragraph({ numbering: { reference: 'numbers', level: 0, instance }, children: [new TextRun(t)] }));
        break;
      }
      case 'gap':
        children.push(new Paragraph({ spacing: { before: 160, after: 160 }, children: [new TextRun({ text: b.text, italics: true, color: GREY })] }));
        break;
      default: break;
    }
  }

  const listLevel = (format, text) => ({
    level: 0, format, text, alignment: AlignmentType.LEFT,
    style: { paragraph: { indent: { left: 720, hanging: 360 }, spacing: { after: 60 } } },
  });
  const heading = (size, before, after) => ({
    run: { font: 'Calibri', size, bold: true, color: '1A1A1A' },
    paragraph: { spacing: { before, after } },
  });
  // Sizes are in twentieths of a point; run sizes in half-points (22 = 11 pt).
  const page = usesLetterPaper() ? { width: 12240, height: 15840 } : { width: 11906, height: 16838 };

  const doc = new Document({
    title: model.title,
    creator: APP_NAME,
    description: model.meta.join(', '),
    styles: {
      default: {
        document: { run: { font: 'Calibri', size: 22 }, paragraph: { spacing: { after: 140, line: 276 } } },
        heading1: heading(36, 0, 120),
        heading2: heading(28, 320, 120),
        heading3: heading(24, 260, 100),
      },
    },
    numbering: {
      config: [
        { reference: 'bullets', levels: [listLevel(LevelFormat.BULLET, '\u2022')] },
        { reference: 'numbers', levels: [listLevel(LevelFormat.DECIMAL, '%1.')] },
      ],
    },
    sections: [{
      properties: { page: { size: page, margin: { top: 1440, right: 1440, bottom: 1440, left: 1440 } } },
      footers: {
        default: new Footer({
          children: [new Paragraph({
            alignment: AlignmentType.CENTER,
            children: [new TextRun({ children: ['Page ', PageNumber.CURRENT, ' of ', PageNumber.TOTAL_PAGES], size: 18, color: GREY })],
          })],
        }),
      },
      children,
    }],
  });

  const blob = await Packer.toBlob(doc);
  // Packer leaves the type generic; name it so the save dialog and Google Drive treat it as Word.
  return blob.type === DOCX_MIME ? blob : new Blob([blob], { type: DOCX_MIME });
}
