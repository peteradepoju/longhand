// Google Docs export. The person signs in to Google in a pop-up (Google Identity Services token flow), then
// the Word file is uploaded to their Drive with a request that asks Google to convert it to a Google Doc.
//
// Privacy: the only permission asked for is drive.file, which lets this app see the files it created and
// nothing else in the person's Drive. The access token lives in this variable only: it is never stored.
import { getSetting } from '../core/settings.js';
import { isNative } from '../core/platform.js';
import { UserError } from '../core/util.js';
import { loadScript } from './save.js';
import { buildDocModel, assertHasContent, splitDocModel } from './docmodel.js';
import { toDocxBlob, DOCX_MIME } from './docx.js';

const GSI_URL = 'https://accounts.google.com/gsi/client';
const SCOPE = 'https://www.googleapis.com/auth/drive.file';
const UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,webViewLink';
// Google Docs stops accepting a document at a little over a million characters.
const MAX_DOC_CHARS = 900_000;
const WORD_FALLBACK = 'You can also download the Word file and open it in Google Docs.';

let token = null;   // { value, expiresAt, clientId }, memory only

const clientId = () => String(getSetting('googleClientId') || '').trim();

export function googleDocsAvailable() {
  return !!clientId() && navigator.onLine !== false && !isNative();
}

async function loadGoogle() {
  if (globalThis.google?.accounts?.oauth2) return;
  try { await loadScript(GSI_URL); } catch (err) {
    throw new UserError(`Google could not be reached. Check your connection and try again. ${WORD_FALLBACK}`, { cause: err });
  }
  if (!globalThis.google?.accounts?.oauth2) {
    throw new UserError(`Google sign-in did not load. Try again in a moment. ${WORD_FALLBACK}`);
  }
}

function requestToken(id) {
  return new Promise((resolve, reject) => {
    try {
      const client = globalThis.google.accounts.oauth2.initTokenClient({
        client_id: id,
        scope: SCOPE,
        callback: (resp) => {
          if (resp?.access_token) {
            const granted = globalThis.google.accounts.oauth2.hasGrantedAllScopes?.(resp, SCOPE);
            if (granted === false) {
              reject(new UserError('Google did not give permission to create files, so nothing was uploaded. Choose Google Docs again and leave the Drive box ticked.'));
            } else resolve(resp);
          } else {
            reject(new UserError(`Google sign-in was not finished, so nothing was uploaded. Choose Google Docs again when you are ready. ${WORD_FALLBACK}`));
          }
        },
        error_callback: (err) => {
          if (err?.type === 'popup_closed') {
            reject(new UserError('The Google sign-in window was closed before it finished, so nothing was uploaded. Choose Google Docs again when you are ready.'));
          } else if (err?.type === 'popup_failed_to_open') {
            reject(new UserError('Your browser blocked the Google sign-in window. Allow pop-ups for this site, then choose Google Docs again.'));
          } else {
            reject(new UserError(`Google sign-in did not work. Try again in a moment. ${WORD_FALLBACK}`));
          }
        },
      });
      client.requestAccessToken();
    } catch (err) {
      reject(new UserError(`Google sign-in could not start. Check the Google client ID in Settings. ${WORD_FALLBACK}`, { cause: err }));
    }
  });
}

async function getToken(id) {
  if (token && token.clientId === id && token.expiresAt > Date.now()) return token.value;
  await loadGoogle();
  const resp = await requestToken(id);
  // Treat it as expired a minute early so an upload never starts with a token about to lapse.
  token = { value: resp.access_token, clientId: id, expiresAt: Date.now() + (Number(resp.expires_in) || 3000) * 1000 - 60_000 };
  return token.value;
}

async function uploadAsGoogleDoc(accessToken, name, docxBlob) {
  const boundary = 'longhand' + Math.random().toString(36).slice(2) + Date.now().toString(36);
  const metadata = JSON.stringify({ name, mimeType: 'application/vnd.google-apps.document' });
  const body = new Blob([
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n`,
    `--${boundary}\r\nContent-Type: ${DOCX_MIME}\r\n\r\n`,
    docxBlob,
    `\r\n--${boundary}--`,
  ]);

  let res;
  try {
    res = await fetch(UPLOAD_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': `multipart/related; boundary=${boundary}` },
      body,
    });
  } catch (err) {
    throw new UserError(`No connection to Google Drive. Check your internet and try again. ${WORD_FALLBACK}`, { cause: err });
  }

  if (res.status === 401) {
    token = null;
    throw new UserError('Your Google sign-in has expired. Choose Google Docs again to sign in.');
  }
  if (!res.ok) {
    let reason = '';
    try { reason = (await res.json())?.error?.errors?.[0]?.reason || ''; } catch { /* not JSON */ }
    if (reason === 'storageQuotaExceeded') throw new UserError('Your Google Drive is full, so the document could not be created. Free up space in Drive and try again.');
    if (res.status === 403) {
      throw new UserError(`Google Drive refused the upload. The Google client ID in Settings may not have the Drive API switched on. ${WORD_FALLBACK}`);
    }
    throw new UserError(`Google Drive could not create the document just now. Try again in a moment. ${WORD_FALLBACK}`);
  }
  const file = await res.json().catch(() => ({}));
  const url = file.webViewLink || (file.id ? `https://docs.google.com/document/d/${file.id}/edit` : '');
  if (!url) throw new UserError('Google Drive did not confirm the document. Look in your Drive to see whether it arrived.');
  return url;
}

/**
 * Resolves { url, urls }. `url` opens the document (the first one when a very long transcript had to be
 * split); `urls` lists every part. Must be called straight from a click: the sign-in pop-up is the first
 * thing that happens, before any slow work, because browsers block pop-ups that open late.
 */
export async function exportToGoogleDocs(recId, opts = {}) {
  const id = clientId();
  if (!id) throw new UserError(`Google Docs is not set up yet. Add a Google client ID in Settings. ${WORD_FALLBACK}`);
  if (isNative()) throw new UserError(`Google Docs export is not available in the phone app. ${WORD_FALLBACK}`);
  if (navigator.onLine === false) throw new UserError(`You are offline, so nothing can be sent to Google Docs right now. ${WORD_FALLBACK}`);

  const accessToken = await getToken(id);
  const model = assertHasContent(await buildDocModel(recId, opts));
  const urls = [];
  for (const part of splitDocModel(model, MAX_DOC_CHARS)) {
    urls.push(await uploadAsGoogleDoc(accessToken, part.title, await toDocxBlob(part)));
  }
  return { url: urls[0], urls };
}
