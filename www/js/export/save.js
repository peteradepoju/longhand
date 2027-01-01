// Browser glue for exports: handing a finished file to the person, and loading vendored classic scripts.
import { isNative, isPhone, supports } from '../core/platform.js';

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

// ---------------------------------------------------------------------------- saving inside the phone apps

// Inside the iPhone and Android apps there is no download manager and no navigator.share, so a plain link
// does nothing at all. The file has to be written to disk by native code and then handed to the system share
// sheet, which is where "Save to Files", Drive and Mail live. Both plugins come from the native bridge on
// globalThis.Capacitor; the web build has no bundler to resolve bare imports.
const EXPORT_DIR = 'exports';
const CHUNK_BYTES = 3 * 1024 * 1024;   // each chunk is base64-encoded on its own, so the size is free to choose

const nativePlugins = () => {
  const p = globalThis.Capacitor?.Plugins;
  return p?.Filesystem && p?.Share ? { Filesystem: p.Filesystem, Share: p.Share } : null;
};

/** One slice of a blob as base64, without the "data:...;base64," prefix. */
function sliceToBase64(blob, from, to) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const s = String(reader.result);
      resolve(s.slice(s.indexOf(',') + 1));
    };
    reader.onerror = () => reject(reader.error || new Error('Could not read the file'));
    reader.readAsDataURL(blob.slice(from, to));
  });
}

/**
 * Writes the blob into the app's cache folder a few megabytes at a time, so a twenty hour export never has to
 * exist as one base64 string, and returns the native URI of the finished file.
 */
async function writeToCache(Filesystem, blob, filename) {
  const path = `${EXPORT_DIR}/${filename}`;
  // Clear out whatever the last export left behind. The cache folder is the system's to reclaim, so this is
  // tidiness rather than a guarantee, and a failure here must not stop the export.
  try { await Filesystem.rmdir({ path: EXPORT_DIR, directory: 'CACHE', recursive: true }); } catch { /* nothing to remove */ }
  try { await Filesystem.mkdir({ path: EXPORT_DIR, directory: 'CACHE', recursive: true }); } catch { /* already there */ }

  let at = 0;
  let first = true;
  do {
    const end = Math.min(at + CHUNK_BYTES, blob.size);
    const data = await sliceToBase64(blob, at, end);
    if (first) {
      await Filesystem.writeFile({ path, directory: 'CACHE', data, recursive: true });
      first = false;
    } else {
      await Filesystem.appendFile({ path, directory: 'CACHE', data });
    }
    at = end;
  } while (at < blob.size);

  const { uri } = await Filesystem.getUri({ path, directory: 'CACHE' });
  return uri;
}

const wasCancelled = (err) => {
  const text = `${err?.message || ''} ${err?.errorMessage || ''}`.toLowerCase();
  return /cancel/.test(text) || err?.code === 'CANCELLED';
};

/**
 * Writes the file and opens the share sheet. Resolves 'shared' or 'cancelled'. Throws if the file could not
 * be written, because there is nothing useful to fall back to inside the app.
 */
async function saveNative(blob, filename) {
  const { Filesystem, Share } = nativePlugins();
  const uri = await writeToCache(Filesystem, blob, filename);
  try {
    await Share.share({ title: filename, files: [uri] });
    return 'shared';
  } catch (err) {
    if (wasCancelled(err)) return 'cancelled';
    throw err;
  }
}

/**
 * Gives the file to the person in the way that suits the device:
 *  1. the iPhone and Android apps: native code writes the file, then the system share sheet offers it;
 *  2. desktop Chromium: a real "Save as" dialog, so they choose the folder;
 *  3. phone browsers: the share sheet (Files, Drive, Mail, AirDrop), when the browser can share files;
 *  4. everything else: an ordinary download.
 * Resolves 'saved', 'shared' or 'cancelled'. Closing the dialog is a normal choice, not an error.
 */
export async function saveBlob(blob, filename) {
  if (isNative() && nativePlugins()) return saveNative(blob, filename);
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
