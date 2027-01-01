// Audio player for one recording. A recording is stored as many small files (a few minutes each), so the
// player loads one file at a time and moves to the next when it ends. Only one file is ever in memory,
// which is what keeps a 20 hour recording playable on a phone.
import { listSegmentMeta, getSegment } from '../core/db.js';
import { formatDuration } from '../core/util.js';
import { h } from './dom.js';
import { icon } from './icons.js';

const SPEEDS = [1, 1.25, 1.5, 2];

export async function createPlayer(recId) {
  const metas = await listSegmentMeta(recId);
  if (!metas.length) {
    return { el: h('p', { class: 'hint', text: 'No audio was saved for this recording.' }), seekToWall() {}, destroy() {} };
  }

  // Where each file starts on the recording's own clock (kept audio only, silence and pauses left out).
  const starts = [];
  let totalMs = 0;
  for (const m of metas) { starts.push(totalMs); totalMs += m.audioMs || 0; }

  const audio = new Audio();
  audio.preload = 'auto';
  let idx = -1;
  let url = null;
  let loadToken = 0;
  let dragging = false;
  let speed = 0;
  let dead = false;
  let pending = null;              // { autoplay } while a file is being read from storage

  const playIcon = h('span', { class: 'player-icon' }, icon('play', 24));
  const playBtn = h('button', { type: 'button', class: 'player-play', 'aria-label': 'Play' }, playIcon);
  const now = h('span', { class: 'player-now', text: formatDuration(0) });
  const range = h('input', { type: 'range', class: 'player-range', min: '0', max: String(Math.max(1, Math.round(totalMs / 1000))), step: '1', value: '0', 'aria-label': 'Position in the recording' });
  const speedBtn = h('button', { type: 'button', class: 'btn btn-quiet btn-small', 'aria-label': 'Playback speed', text: '1x' });
  const problem = h('p', { class: 'inline-error', role: 'alert', hidden: true });

  const positionMs = () => (idx < 0 ? 0 : starts[idx] + (audio.currentTime || 0) * 1000);
  const paint = () => {
    const ms = Math.min(totalMs, positionMs());
    now.textContent = formatDuration(ms);
    if (!dragging) range.value = String(Math.round(ms / 1000));
    range.setAttribute('aria-valuetext', `${formatDuration(ms)} of ${formatDuration(totalMs)}`);
  };
  const setPlaying = (playing) => {
    playIcon.replaceChildren(icon(playing ? 'pause' : 'play', 24));
    playBtn.setAttribute('aria-label', playing ? 'Pause' : 'Play');
  };

  /** Load one stored file and jump to a time inside it. The previous file is released first. */
  async function load(i, atSeconds, autoplay) {
    const mine = ++loadToken;
    const job = pending = { autoplay };
    const settle = () => { if (pending === job) pending = null; };
    audio.pause();
    const seg = await getSegment(recId, metas[i].idx);
    if (dead || mine !== loadToken) return;
    if (!seg?.data) { settle(); fail(); return; }
    if (url) URL.revokeObjectURL(url);
    url = URL.createObjectURL(new Blob([seg.data], { type: seg.mime || 'audio/webm' }));
    idx = i;
    problem.hidden = true;
    audio.src = url;
    audio.playbackRate = SPEEDS[speed];
    await new Promise((resolve) => {
      const done = () => { audio.removeEventListener('loadedmetadata', done); audio.removeEventListener('error', done); resolve(); };
      audio.addEventListener('loadedmetadata', done);
      audio.addEventListener('error', done);
    });
    if (dead || mine !== loadToken) return;
    settle();
    if (audio.error) return;
    if (atSeconds > 0.05) { try { audio.currentTime = atSeconds; } catch { /* a file with no index starts from its beginning */ } }
    paint();
    if (job.autoplay) audio.play().catch(() => setPlaying(false));
  }

  function fail() {
    setPlaying(false);
    problem.textContent = 'This part of the recording could not be played in this browser. You can still export the audio.';
    problem.hidden = false;
  }

  function seekTo(ms, autoplay = !audio.paused) {
    const target = Math.max(0, Math.min(totalMs - 250, ms));
    let i = metas.length - 1;
    while (i > 0 && starts[i] > target) i--;
    const at = (target - starts[i]) / 1000;
    if (i === idx && audio.src) {
      try { audio.currentTime = at; } catch { /* ignore */ }
      paint();
      if (autoplay) audio.play().catch(() => setPlaying(false));
      return;
    }
    return load(i, at, autoplay);
  }

  playBtn.addEventListener('click', () => {
    // A tap while a file is still being read (right after moving the slider, say) changes what happens when
    // it arrives. Starting a new load here would throw the chosen position away and play from the beginning.
    if (pending) { pending.autoplay = !pending.autoplay; return; }
    if (idx < 0) { load(0, 0, true); return; }
    if (audio.paused) audio.play().catch(() => setPlaying(false)); else audio.pause();
  });
  speedBtn.addEventListener('click', () => {
    speed = (speed + 1) % SPEEDS.length;
    audio.playbackRate = SPEEDS[speed];
    speedBtn.textContent = `${SPEEDS[speed]}x`;
  });
  range.addEventListener('input', () => { dragging = true; now.textContent = formatDuration(Number(range.value) * 1000); });
  range.addEventListener('change', () => { dragging = false; seekTo(Number(range.value) * 1000); });

  audio.addEventListener('play', () => setPlaying(true));
  audio.addEventListener('pause', () => setPlaying(false));
  audio.addEventListener('timeupdate', paint);
  audio.addEventListener('error', () => { if (audio.src) fail(); });
  audio.addEventListener('ended', () => {
    if (idx + 1 < metas.length) load(idx + 1, 0, true);
    else { setPlaying(false); paint(); }
  });

  const skip = (label, name, deltaMs) => h('button', { type: 'button', class: 'icon-btn', 'aria-label': label, onclick: () => seekTo(positionMs() + deltaMs) }, icon(name, 22));

  const el = h('div', { class: 'player', id: 'player' },
    h('div', { class: 'player-row' }, playBtn,
      h('div', { class: 'player-track' }, range,
        h('div', { class: 'player-times' }, now, h('span', { class: 'player-total', text: formatDuration(totalMs) })))),
    h('div', { class: 'player-row player-extras' },
      skip('Back 10 seconds', 'back10', -10000), skip('Forward 10 seconds', 'fwd10', 10000),
      h('span', { class: 'grow' }), speedBtn),
    problem);

  return {
    el,
    /** Play from a moment on the wall clock (a paragraph's time). Uses each file's timeline to find the spot. */
    seekToWall(wall) {
      let i = 0;
      for (let k = 0; k < metas.length; k++) if ((metas[k].startWall ?? Infinity) <= wall) i = k;
      const timeline = metas[i].timeline?.length ? metas[i].timeline : [{ t: 0, wall: metas[i].startWall || wall }];
      let entry = timeline[0];
      for (const e of timeline) if (e.wall <= wall) entry = e;
      const t = Math.max(0, entry.t + (wall - entry.wall) / 1000);
      return seekTo(starts[i] + Math.min(t * 1000, Math.max(0, (metas[i].audioMs || 0) - 250)), true);
    },
    destroy() {
      dead = true;
      loadToken++;
      audio.pause();
      audio.removeAttribute('src');
      audio.load();
      if (url) URL.revokeObjectURL(url);
      url = null;
    },
  };
}
