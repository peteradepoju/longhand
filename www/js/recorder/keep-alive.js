// Things that keep a long recording alive: the screen wake lock and the single-writer Web Lock.
import { supports } from '../core/platform.js';

export const LOCK_NAME = 'longhand-recorder';
/** Held by the page that is writing a recording, for as long as it writes. Crash recovery only touches a
 *  recording whose lock is free: a heartbeat can go stale while the page is merely frozen, a lock cannot. */
export const recLockName = (recId) => `longhand-rec-${recId}`;

/** Screen Wake Lock wrapper. The browser drops the lock whenever the page is hidden, so acquire() is
 *  called again every time the page becomes visible. */
export class ScreenAwake {
  constructor() { this._sentinel = null; this._wanted = false; }

  async acquire() {
    this._wanted = true;
    if (!supports.wakeLock() || this._sentinel || document.visibilityState !== 'visible') return;
    try {
      const sentinel = await navigator.wakeLock.request('screen');
      if (!this._wanted) { sentinel.release().catch(() => {}); return; }
      this._sentinel = sentinel;
      sentinel.addEventListener('release', () => { if (this._sentinel === sentinel) this._sentinel = null; });
    } catch {
      // Refused (low battery, power saver, no permission). Recording still works; the screen may dim.
    }
  }

  release() {
    this._wanted = false;
    const s = this._sentinel;
    this._sentinel = null;
    if (s) s.release().catch(() => {});
  }
}

/**
 * Take the recorder Web Lock without waiting. Resolves { held, release }.
 * The lock does two jobs: only one tab can record at a time, and Chromium does not freeze a hidden tab
 * that holds a Web Lock. Browsers without Web Locks report held: true (nothing to enforce).
 */
export function holdWebLock(name = LOCK_NAME) {
  if (!supports.webLocks()) return Promise.resolve({ held: true, release() {} });
  return new Promise((resolve) => {
    navigator.locks.request(name, { ifAvailable: true }, (lock) => {
      if (!lock) { resolve({ held: false, release() {} }); return undefined; }
      // The lock is held for as long as this promise stays pending.
      return new Promise((release) => resolve({ held: true, release }));
    }).catch(() => resolve({ held: true, release() {} }));
  });
}
