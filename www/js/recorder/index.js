// Recorder entry point. getRecorder() returns the one recorder for this app:
// the WebRecorder in a browser, the NativeRecorder inside the iPhone and Android apps.
//
// Recorder interface (both implementations, see CONTRACT.md):
//   state 'idle'|'recording'|'paused'|'interrupted', current (live Recording or null)
//   start({ title, kind, mode }) -> recId, pause(), resume(), stop() -> Recording, recoverInterrupted() -> Recording[]
//   events: 'state', 'tick', 'level', 'segment', 'interrupted', 'resumed', 'error'
import { isNative } from '../core/platform.js';
import { WebRecorder } from './web-recorder.js';

let instance = null;

// The native recorder is loaded only inside the native apps, so the web build never fetches it.
// getRecorder() has to answer synchronously, so the module is loaded here, while this file is loading.
if (isNative()) {
  try {
    const mod = await import('./native-recorder.js');
    const Native = mod.NativeRecorder || mod.default;
    if (typeof mod.getNativeRecorder === 'function') instance = mod.getNativeRecorder();
    else if (typeof Native === 'function') instance = new Native();
    else if (Native && typeof Native.start === 'function') instance = Native;
    if (!instance) throw new Error('native-recorder.js has no recorder export');
  } catch (err) {
    // Better a recorder that stops when the phone locks than no recorder at all.
    console.error('[recorder] native recorder unavailable, using the web recorder', err);
    instance = null;
  }
}

export function getRecorder() {
  if (!instance) instance = new WebRecorder();
  return instance;
}
