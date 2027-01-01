// Export module: everything that turns a recording into something a person can keep or share.
// See CONTRACT.md, "Export module". Each format lives in its own file and heavy libraries load on first use.
import { supports } from '../core/platform.js';
import { UserError } from '../core/util.js';
import { buildDocModel, assertHasContent } from './docmodel.js';
import { toMarkdown, toText } from './text.js';
import { toHtml } from './html.js';

export { buildDocModel } from './docmodel.js';
export { exportAudio } from './audio.js';
export { saveBlob } from './save.js';
export { googleDocsAvailable, exportToGoogleDocs } from './gdocs.js';

/** Resolves { blob, filename } for 'docx' | 'pdf' | 'md' | 'txt'. opts are the buildDocModel options. */
export async function exportFile(recId, format, opts = {}) {
  const model = assertHasContent(await buildDocModel(recId, opts));
  switch (format) {
    case 'docx': {
      const { toDocxBlob } = await import('./docx.js');
      return { blob: await toDocxBlob(model), filename: `${model.stem}.docx` };
    }
    case 'pdf': {
      const { toPdfBlob } = await import('./pdf.js');
      return { blob: await toPdfBlob(model), filename: `${model.stem}.pdf` };
    }
    case 'md':
      return { blob: new Blob([toMarkdown(model)], { type: 'text/markdown;charset=utf-8' }), filename: `${model.stem}.md` };
    case 'txt':
      // Windows line endings: old Notepad shows everything on one line otherwise, and every other editor copes.
      return { blob: new Blob([toText(model).replace(/\n/g, '\r\n')], { type: 'text/plain;charset=utf-8' }), filename: `${model.stem}.txt` };
    default:
      throw new UserError('That file type is not available. Choose Word, PDF, Markdown or Text.');
  }
}

/**
 * Puts the document on the clipboard twice: as formatted HTML (headings and lists survive a paste into
 * Word, Google Docs, Notion or email) and as plain text for everything else.
 */
export async function copyFormatted(recId, opts = {}) {
  if (!supports.clipboardHtml()) {
    throw new UserError('This browser cannot copy formatted text. Download the Word file instead.');
  }
  const modelReady = buildDocModel(recId, opts).then(assertHasContent);
  const html = modelReady.then((m) => new Blob([toHtml(m)], { type: 'text/html' }));
  const text = modelReady.then((m) => new Blob([toText(m)], { type: 'text/plain' }));
  // Only used by the second attempt below; marked handled so a failed first attempt leaves no stray warning.
  html.catch(() => {}); text.catch(() => {});

  try {
    // Safari only allows a clipboard write that starts inside the click itself, so the item is created
    // now and filled in by promises while the document is being built.
    await navigator.clipboard.write([new ClipboardItem({ 'text/html': html, 'text/plain': text })]);
  } catch (first) {
    // Either the document could not be built (rethrown here as the real reason)...
    const [h, t] = await Promise.all([html, text]);
    try {
      // ...or this browser wants finished Blobs rather than promises.
      await navigator.clipboard.write([new ClipboardItem({ 'text/html': h, 'text/plain': t })]);
    } catch (err) {
      throw new UserError('The browser did not allow copying. Click on the page and try again, or download the Word file instead.', { cause: err });
    }
  }
}
