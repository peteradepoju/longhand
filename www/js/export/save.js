// Browser glue for exports: handing a finished file to the person, and loading vendored classic scripts.
import { isPhone, supports } from '../core/platform.js';

const scriptLoads = new Map();

/**
 * Loads a classic (non-module) script once by inserting a script element, which is the only way the page's
 * Content-Security-Policy allows. A failed load is forgotten so a later try can succeed (for example once
 * the connection is back).
 */
export function loadScript(src) {
  if (scriptLoads.has(src)) return scriptLoads.get(src);
  const p = new Promise((resolve, reject) => {
    const el = document.createElement('script');
    el.src = src;
    el.async = true;
    el.onload = () => resolve();
    el.onerror = () => { el.remove(); scriptLoads.delete(src); reject(new Error('Could not load ' + src)); };
    document.head.appendChild(el);
  });
  scriptLoads.set(src, p);
  return p;
}

const DESCRIPTIONS = {
  docx: 'Word document', pdf: 'PDF document', md: 'Markdown file', txt: 'Text file',
  webm: 'Audio file', m4a: 'Audio file', aac: 'Audio file', ogg: 'Audio file', wav: 'Audio file', zip: 'Zip archive',
};

function pickerTypes(blob, filename) {
  const ext = (filename.match(/\.([a-z0-9]+)$/i)?.[1] || '').toLowerCase();
  // The picker rejects mime types with parameters ("audio/webm;codecs=opus"), so keep only the bare type.
  const mime = (blob.type || '').split(';')[0].trim();
  if (!ext || !/^[\w.+-]+\/[\w.+-]+$/.test(mime)) return undefined;
  return [{ description: DESCRIPTIONS[ext] || 'File', accept: { [mime]: ['.' + ext] } }];
}

function downloadWithLink(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.rel = 'noopener';
  a.hidden = true;
  document.body.appendChild(a);
  a.click();
  a.remove();
  // Revoking straight away cancels the download in some browsers; a minute is plenty even for large audio.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/**
 * Gives the file to the person in the way that suits the device:
 *  1. desktop Chromium: a real "Save as" dialog, so they choose the folder;
 *  2. phones: the share sheet (Files, Drive, Mail, AirDrop), when the browser can share files;
 *  3. everything else: an ordinary download.
 * Resolves 'saved', 'shared' or 'cancelled'. Closing the dialog is a normal choice, not an error.
 */
export async function saveBlob(blob, filename) {
  if (supports.savePicker() && !isPhone()) {
    try {
      const types = pickerTypes(blob, filename);
      const handle = await window.showSaveFilePicker({ suggestedName: filename, ...(types ? { types } : {}) });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return 'saved';
    } catch (err) {
      if (err?.name === 'AbortError') return 'cancelled';
      // Most often SecurityError: building a big file took longer than the browser's few-second click
      // allowance, so the dialog may not open any more. A plain download still works.
      console.warn('[export] save dialog not available, downloading instead:', err?.name);
    }
  } else if (isPhone() && supports.share() && typeof File !== 'undefined') {
    const file = new File([blob], filename, { type: blob.type || 'application/octet-stream' });
    let canShare = false;
    try { canShare = !!navigator.canShare?.({ files: [file] }); } catch { canShare = false; }
    if (canShare) {
      try {
        await navigator.share({ files: [file], title: filename });
        return 'shared';
      } catch (err) {
        if (err?.name === 'AbortError') return 'cancelled';
        console.warn('[export] share sheet not available, downloading instead:', err?.name);
      }
    }
  }
  downloadWithLink(blob, filename);
  return 'saved';
}
