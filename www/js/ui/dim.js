// Dim screen: a black full-screen cover for a pocket, a lectern or a dark room. The screen has to stay on
// for a web recording to continue, so this makes "on" as dark and as quiet as possible. Two taps to leave,
// so a brush against a pocket does not wake it.
import { formatDuration } from '../core/util.js';
import { h } from './dom.js';
import { clock } from './format.js';

const SECOND_TAP_MS = 2500;

/** Returns a close function. The display is driven by the recorder's own ticks; there is no timer here. */
export function openDim(recorder) {
  const time = h('div', { class: 'dim-clock', text: clock(Date.now()) });
  const elapsed = h('div', { class: 'dim-elapsed', text: formatDuration(0) });
  const state = h('div', { class: 'dim-state', text: '' });
  const hint = h('div', { class: 'dim-hint', text: 'Tap twice to return' });
  const block = h('div', { class: 'dim-block' }, time, elapsed, state, hint);
  const cover = h('div', { class: 'dim', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Screen dimmed. Tap twice or press Escape to return.', tabindex: '-1' }, block);

  let ticks = 0;
  let lastTap = 0;
  const offs = [];

  const close = () => {
    offs.forEach((off) => off());
    document.removeEventListener('keydown', onKey);
    cover.remove();
  };
  const onKey = (e) => { if (e.key === 'Escape') close(); };

  const label = () => {
    state.textContent = recorder.state === 'paused' ? 'Paused'
      : recorder.state === 'interrupted' ? 'Recording stopped. Tap twice.' : '';
    // An interruption must be noticed even with the screen dimmed.
    cover.classList.toggle('is-alert', recorder.state === 'interrupted');
  };

  offs.push(recorder.on('tick', ({ elapsedMs }) => {
    time.textContent = clock(Date.now());
    elapsed.textContent = formatDuration(elapsedMs);
    // Nudge the text once a minute so hours on one spot do not mark an OLED screen.
    if (++ticks % 60 === 0) {
      block.style.transform = `translate(${Math.round(Math.random() * 40 - 20)}px, ${Math.round(Math.random() * 80 - 40)}px)`;
    }
  }));
  offs.push(recorder.on('state', ({ state: s }) => { if (s === 'idle') close(); else label(); }));

  cover.addEventListener('click', () => {
    const now = performance.now();
    if (now - lastTap < SECOND_TAP_MS) { close(); return; }
    lastTap = now;
    hint.textContent = 'Tap once more to return';
    cover.classList.add('is-waking');
  });
  document.addEventListener('keydown', onKey);

  if (recorder.current) elapsed.textContent = formatDuration(recorder.current.elapsedMs || 0);
  label();
  document.body.appendChild(cover);
  cover.focus();
  return close;
}
