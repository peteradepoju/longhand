// Export menu for one recording. Each item builds the file with the Export module and hands it to the
// person (save dialog on a laptop, share sheet on a phone).
import { exportFile, exportAudio, saveBlob, copyFormatted, googleDocsAvailable, exportToGoogleDocs } from '../export/index.js';
import { h, openDialog, toast, messageFor } from './dom.js';   // toast: success only, after the menu has closed
import { icon } from './icons.js';

/** hasDocument: there is a transcript or notes to put in a document. hasAudio: there is stored audio. */
export function openExportMenu(rec, { hasDocument, hasAudio }) {
  return openDialog((close) => {
    const note = h('p', { class: 'hint menu-note', role: 'status', 'aria-live': 'polite' });
    const items = [];
    let busy = false;

    /** Runs one export with the menu locked, then closes the menu and reports what happened. */
    const run = (row, work) => {
      if (busy) return;
      busy = true;
      items.forEach((b) => { b.disabled = true; });
      row.classList.add('is-busy');
      note.classList.remove('inline-error');
      note.textContent = 'Preparing your file';
      // work() is called synchronously so the first thing it does still counts as part of the tap. The
      // clipboard and the Google sign-in window both depend on that.
      let pending;
      try { pending = Promise.resolve(work((text) => { note.textContent = text; })); } catch (err) { pending = Promise.reject(err); }
      pending.then((message) => {
        close();
        if (message) toast(message.text || message, 'success', message.action ? { action: message.action } : {});
      }).catch((err) => {
        busy = false;
        items.forEach((b) => { b.disabled = !!b.dataset.off; });
        row.classList.remove('is-busy');
        // Said here, inside the menu, where the person is looking. The menu stays open so they can try again
        // or pick another format.
        note.classList.add('inline-error');
        note.textContent = messageFor(err, 'The export did not finish. Try again.');
        note.scrollIntoView?.({ block: 'nearest' });
      });
    };

    const saveAs = async (result) => {
      const outcome = await saveBlob(result.blob, result.filename);
      if (outcome === 'cancelled') return '';                    // closing the save dialog is a choice, not an error
      return outcome === 'shared' ? `Shared ${result.filename}.` : `Saved ${result.filename}.`;
    };
    const fileItem = (format) => () => exportFile(rec.id, format).then(saveAs);

    const item = (id, iconName, label, detail, work, enabled = true) => {
      const row = h('button', { type: 'button', class: 'menu-item', id: `export-${id}`, disabled: !enabled, dataset: enabled ? {} : { off: '1' } },
        icon(iconName, 22), h('span', { class: 'menu-text' }, h('span', { class: 'menu-label', text: label }), h('span', { class: 'menu-detail', text: detail })));
      row.addEventListener('click', () => run(row, work));
      items.push(row);
      return h('li', null, row);
    };

    const google = googleDocsAvailable()
      ? item('gdocs', 'doc', 'Google Docs', 'Creates a document in your Google Drive.', async () => {
        const { url, urls } = await exportToGoogleDocs(rec.id);
        // The browser may refuse a new tab this long after the tap, so the toast always carries the link too.
        try { window.open(url, '_blank', 'noopener'); } catch { /* the link in the toast still works */ }
        const text = urls?.length > 1 ? `The transcript was long, so it was split into ${urls.length} Google Docs.` : 'Created in Google Docs.';
        return { text, action: { label: 'Open document', href: url } };
      }, hasDocument)
      : item('gdocs', 'doc', 'Open in Google Docs', 'Downloads a Word file. In Google Drive choose New, then File upload, and open it.', fileItem('docx'), hasDocument);

    return [
      h('div', { class: 'dialog-head' },
        h('h2', { class: 'dialog-title', text: 'Export' }),
        h('button', { type: 'button', class: 'icon-btn', 'aria-label': 'Close', onclick: () => close() }, icon('close', 20))),
      hasDocument ? null : h('p', { class: 'hint', text: 'Documents are available once the recording is transcribed. The audio can be exported now.' }),
      h('ul', { class: 'menu' },
        item('docx', 'doc', 'Word', 'A formatted document with headings (.docx).', fileItem('docx'), hasDocument),
        item('pdf', 'doc', 'PDF', 'Ready to print or send.', fileItem('pdf'), hasDocument),
        item('md', 'doc', 'Markdown', 'For Notion, Obsidian and similar apps.', fileItem('md'), hasDocument),
        item('txt', 'doc', 'Text', 'Plain text that opens anywhere.', fileItem('txt'), hasDocument),
        item('copy', 'copy', 'Copy formatted', 'Paste into an email or a document with headings kept.', () => copyFormatted(rec.id).then(() => 'Copied. Paste it wherever you need it.'), hasDocument),
        google,
        item('audio', 'audio', 'Audio', 'One file with the whole recording.', (say) => exportAudio(rec.id, { onProgress: (p) => { if (p?.message) say(p.message); } }).then(saveAs), hasAudio)),
      note,
    ];
  }, { className: 'dialog-menu', label: 'Export' });
}
