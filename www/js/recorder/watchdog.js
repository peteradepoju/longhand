// Watchdog: notices when recording cannot continue (microphone unplugged or taken by another app, audio
// engine suspended, device asleep, page frozen) and when it can continue again. It only decides; the
// recorder does the work through _interrupt() and _recover().
import { getSetting } from '../core/settings.js';
import { openMicrophone } from './audio-graph.js';

const MUTE_GRACE_MS = 1500;   // a mute shorter than this is a blip, not an interruption
const STALL_MS = 5000;        // no level reports for this long while the audio engine says it is running
const FROZEN_MS = 15_000;     // nothing at all ran for this long: the device slept or the page was frozen
const FROZEN_FALLBACK_MS = 90_000;   // the fallback meter lives on timers, which a hidden tab may run once a minute
const RETRY_STEP_MS = 5000;   // while interrupted, try again after 5 s, then 10 s, then every 15 s
const RETRY_MAX_MS = 15_000;
const STALL_LIMIT = 3;        // this many silent-engine interruptions in a row and we stop trying by ourselves
const STALL_FORGET_MS = 60_000;   // a minute of healthy recording clears the count

export class Watchdog {
  constructor(recorder) {
    this.r = recorder;
    this._off = [];
    this._trackOff = null;
    this._muteTimer = null;
    this._lastAuto = 0;
    this.frozenMs = null;   // the spec shortens this
    this._canRetry = true;  // false when only the person can fix the cause (storage full, permission taken away)
    this._fails = 0;        // automatic attempts that failed since the interruption began
    this._nextRetry = 0;
    this._stalled = false;  // the current interruption is "the audio engine went silent"
    this._stalls = 0;       // such interruptions in a row
    this._lastStallPerf = 0;
  }

  /** Called by the recorder at the start of every interruption. */
  onInterrupted(canRetry) {
    this._canRetry = canRetry;
    this._fails = 0;
    this._stalled = false;
    this._nextRetry = performance.now() + RETRY_STEP_MS;
  }

  /**
   * Once a second while interrupted: keep trying to continue. One attempt is not enough for an unattended
   * recording. A microphone that reconnects (USB, Bluetooth) is often not back yet when the first attempt
   * runs, and no further event may ever arrive to trigger another.
   */
  retryTick() {
    const r = this.r;
    if (r.state !== 'interrupted' || r._recovering || r._closing || !this._canRetry) return;
    if (performance.now() < this._nextRetry) return;
    this.autoRecover(true);
  }

  install(stream) {
    this.uninstall();
    const r = this.r;
    const listen = (target, type, fn) => {
      if (!target?.addEventListener) return;
      target.addEventListener(type, fn);
      this._off.push(() => target.removeEventListener(type, fn));
    };
    listen(document, 'visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        // The browser drops the screen wake lock whenever the page is hidden.
        if (r.state !== 'idle' && getSetting('keepScreenOn')) r._screen.acquire();
        r._pump(performance.now());   // notices right away that the device was asleep
        this.check();
        this.autoRecover();
      } else if (r.state !== 'idle') {
        r._heartbeat();   // going to the background: save progress in case the page is thrown away
      }
    });
    listen(window, 'pagehide', () => {
      if (r.state === 'idle') return;
      // Best effort: hand the last audio to the database before the page goes away.
      r._writer?.flush();
      r._heartbeat();
    });
    listen(navigator.mediaDevices, 'devicechange', () => { this.check(); this.autoRecover(); });
    this.watchTrack(stream);
  }

  /** Follow the microphone track of this stream (called again when the microphone is reopened). */
  watchTrack(stream) {
    this._trackOff?.();
    this._trackOff = null;
    clearTimeout(this._muteTimer);
    const track = stream?.getAudioTracks()[0];
    if (!track) return;
    const r = this.r;
    const onEnded = () => {
      r._interrupt('The microphone was disconnected.');
      // Often another microphone is still there (a headset was unplugged, the laptop has its own).
      setTimeout(() => this.autoRecover(true), 1000);
    };
    const onMute = () => {
      clearTimeout(this._muteTimer);
      this._muteTimer = setTimeout(() => {
        if (track.muted && track.readyState === 'live') r._interrupt('The microphone was muted or taken over by another app.');
      }, MUTE_GRACE_MS);
    };
    const onUnmute = () => { clearTimeout(this._muteTimer); this.autoRecover(); };
    track.addEventListener('ended', onEnded);
    track.addEventListener('mute', onMute);
    track.addEventListener('unmute', onUnmute);
    this._trackOff = () => {
      track.removeEventListener('ended', onEnded);
      track.removeEventListener('mute', onMute);
      track.removeEventListener('unmute', onUnmute);
    };
  }

  uninstall() {
    for (const off of this._off) off();
    this._off = [];
    this._trackOff?.();
    this._trackOff = null;
    clearTimeout(this._muteTimer);
  }

  /** AudioContext state changes: 'suspended', 'interrupted' (iOS, during a call) or back to 'running'. */
  onContextState(state) {
    if (state === 'running') this.autoRecover();
    else if (state === 'suspended' || state === 'interrupted') {
      this.r._interrupt('The device paused audio, for example for a call or another app.');
    }
  }

  /** Once a second: catch a dead microphone or a silent audio engine that fired no event. */
  check() {
    const r = this.r;
    if ((r.state !== 'recording' && r.state !== 'paused') || r._closing) return;
    const track = r._stream?.getAudioTracks()[0];
    if (!track || track.readyState === 'ended') {
      r._interrupt('The microphone was disconnected.');
      this.autoRecover(true);
      return;
    }
    // In fallback mode the level reports come from timers, which say nothing while the tab is hidden.
    if (r._graph?.fallback && document.hidden) return;
    const now = performance.now();
    if (now - r._lastVadPerf > STALL_MS) {
      if (now - this._lastStallPerf > STALL_FORGET_MS) this._stalls = 0;
      this._lastStallPerf = now;
      this._stalls++;
      if (this._stalls > STALL_LIMIT) {
        // A new audio engine and a new microphone did not help. Stopping and starting every few seconds would
        // only cut the recording into slivers, so wait for the person.
        r._interrupt('The microphone keeps going silent. Check that it is connected and that no other app is using it, then press Resume.', { retry: false });
        this._stalled = true;   // Resume still starts from a fresh engine
        return;
      }
      r._interrupt('The microphone stopped sending sound.');
      this._stalled = true;
      this.autoRecover(true);
    }
  }

  /** True when the gap since the recorder last ran means the device slept or the page was frozen. */
  wasFrozen(wallGapMs) {
    return wallGapMs > (this.frozenMs ?? (this.r._graph?.fallback ? FROZEN_FALLBACK_MS : FROZEN_MS));
  }

  /** Make sure a live microphone track is feeding a running audio graph again. Throws UserError if not. */
  async restoreInput() {
    const r = this.r;
    const track = r._stream?.getAudioTracks()[0];
    // After a stall the engine still says "running" while nothing flows, so resuming it proves nothing:
    // start over with a new microphone stream and a new audio engine.
    const rebuild = this._stalled;
    let needMic = rebuild || !track || track.readyState === 'ended';
    if (!needMic && track.muted) {
      // A muted track often comes back by itself (a call ended, another app let go). Give it 3 s.
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 3000);
        track.addEventListener('unmute', () => { clearTimeout(t); resolve(); }, { once: true });
      });
      needMic = track.muted || track.readyState === 'ended';
    }
    if (needMic) {
      const fresh = await openMicrophone();
      r._stream?.getTracks().forEach((t) => t.stop());
      r._stream = fresh;
      this.watchTrack(fresh);
    }
    if (!rebuild && await r._graph.resume() && await r._graph.advancing()) {
      if (needMic) r._graph.attach(r._stream);
      return;
    }
    // The audio engine would not come back (closed, or stuck after a long sleep): build a new one.
    const old = r._graph;
    const graph = r._newGraph();
    await graph.open(r._stream, { forceFallback: old.fallback });
    r._graph = graph;
    old.close();
  }

  /** Try to continue without asking the person, at most once every 2 s unless forced. */
  autoRecover(force = false) {
    const r = this.r;
    if (r.state !== 'interrupted' || r._recovering || r._closing) return;
    const now = performance.now();
    if (!force && now - this._lastAuto < 2000) return;
    this._lastAuto = now;
    r._recover().then(() => {
      if (r.state !== 'interrupted') this._fails = 0;
    }, (err) => {
      console.warn('[recorder] could not continue automatically', err);
      this._fails++;
      // A device change or an unmute right after a failed attempt is the best hint that it will work now.
      this._lastAuto = 0;
      this._nextRetry = performance.now() + Math.min(RETRY_MAX_MS, RETRY_STEP_MS * this._fails);
      // Asking again cannot help when the browser refuses the microphone: the person has to allow it.
      if (err?.code === 'mic-denied') this._canRetry = false;
    });
  }
}
