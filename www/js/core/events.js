// Tiny event emitter used by every module.
export class Emitter {
  constructor() { this._h = new Map(); }
  on(evt, fn) {
    if (!this._h.has(evt)) this._h.set(evt, new Set());
    this._h.get(evt).add(fn);
    return () => this.off(evt, fn);
  }
  off(evt, fn) { this._h.get(evt)?.delete(fn); }
  emit(evt, payload) {
    const hs = this._h.get(evt);
    if (!hs) return;
    for (const fn of [...hs]) {
      try { fn(payload); } catch (err) { console.error(`[events] handler for "${evt}" failed`, err); }
    }
  }
}

// App-wide bus. Events: 'recordings-changed' {id?}, 'transcript-changed' {recId}, 'notes-changed' {recId},
// 'settings-changed' {key}, 'toast' {message, kind}
export const bus = new Emitter();
