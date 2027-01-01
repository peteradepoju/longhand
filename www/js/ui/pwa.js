// Installable-app plumbing: the service worker (offline app shell) and the browser's install prompt.
import { Emitter } from '../core/events.js';
import { isNative, isStandalone } from '../core/platform.js';
import { toast } from './dom.js';

export const pwa = new Emitter();      // emits 'install-available' when the Install button can be shown or must go

let deferredPrompt = null;

// Chromium (Android, Windows, Mac, Chromebook) offers an install prompt we can trigger from our own button.
// Safari never fires this; Help explains the Share menu route instead.
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredPrompt = e;
  pwa.emit('install-available', true);
});
window.addEventListener('appinstalled', () => {
  deferredPrompt = null;
  pwa.emit('install-available', false);
});

export const canInstall = () => !!deferredPrompt && !isStandalone();

/** Shows the browser's own install dialog. Resolves true when the person accepted. */
export async function promptInstall() {
  if (!deferredPrompt) return false;
  const evt = deferredPrompt;
  deferredPrompt = null;                               // the browser allows one use per event
  pwa.emit('install-available', false);
  evt.prompt();
  const choice = await evt.userChoice.catch(() => null);
  return choice?.outcome === 'accepted';
}

/**
 * Registers the service worker. isRecording() answers the worker's question "is this window recording?".
 *
 * A new version never swaps in underneath an open window: this page keeps the files it started with, and its
 * lazily loaded screens must come from the same version. The new version waits until every Longhand window is
 * closed, or until the person presses Reload on the message shown here, and never while a window is recording.
 * Returns a function to call when a recording ends, which shows that message if an update is waiting.
 */
export function registerServiceWorker(isRecording) {
  // The native apps load their files from the app bundle; a service worker would only get in the way.
  if (isNative() || !('serviceWorker' in navigator)) return () => {};
  const sw = navigator.serviceWorker;
  let registration = null;
  let closeOffer = null;               // closes the "new version" message while it is showing
  let reloading = false;

  sw.addEventListener('message', (e) => {
    if (e.data?.type === 'longhand:are-you-recording') e.ports[0]?.postMessage({ recording: !!isRecording() });
  });

  // A new version took over: Reload was pressed here or in another Longhand window. This page's files and the
  // worker's no longer match, so reload unless that would cut a recording short (the worker does not take
  // over while one is running, so that is a last line of defence).
  let controlled = !!sw.controller;
  sw.addEventListener('controllerchange', () => {
    if (!controlled) { controlled = true; return; }    // first install: nothing changed for this window
    if (reloading) { location.reload(); return; }
    if (isRecording()) return;
    toast('Longhand was updated in another window. Reload this one to keep using it.', 'info', { action: { label: 'Reload', onclick: () => location.reload() }, ms: 0 });
  });

  const applyUpdate = () => {
    const waiting = registration?.waiting;
    if (!waiting) { location.reload(); return; }
    if (isRecording()) { toast('Stop the recording first. The update will wait.', 'info'); return; }
    const channel = new MessageChannel();
    channel.port1.onmessage = (e) => {
      if (e.data?.activated) return;                   // 'controllerchange' reloads the page
      reloading = false;
      toast('Another Longhand window is recording. The update will wait until it stops.', 'info');
    };
    reloading = true;
    waiting.postMessage({ type: 'longhand:activate' }, [channel.port2]);
  };

  /** Shows the "new version" message once, when an update is waiting and this window is not recording. */
  const offerUpdate = () => {
    if (closeOffer || reloading || !registration?.waiting || !sw.controller || isRecording()) return;
    closeOffer = toast('A new version of Longhand is ready.', 'info', { action: { label: 'Reload', onclick: () => { closeOffer = null; applyUpdate(); } }, ms: 0 });
  };

  const register = async () => {
    try {
      registration = await sw.register('./sw.js', { scope: './' });
      registration.addEventListener('updatefound', () => {
        const next = registration.installing;
        next?.addEventListener('statechange', () => { if (next.state === 'installed') offerUpdate(); });
      });
      offerUpdate();                                   // an update may have been waiting since an earlier visit
    } catch (err) {
      // Offline use is a convenience; recording works without it.
      console.warn('[pwa] service worker not registered', err);
    }
  };
  // After load, so caching the shell never competes with the first paint of the Record screen.
  if (document.readyState === 'complete') register();
  else window.addEventListener('load', register, { once: true });

  return offerUpdate;
}
