// Hash router. Hash routes need no server configuration, so the app works from any static host, from a
// subfolder and inside the native apps alike.
//
// A view is a function (outlet, params) that fills the outlet and may return a cleanup function. Views are
// given as loaders so the heavier screens are only fetched when first opened.
import { clear, h } from './dom.js';

export function currentPath() {
  const raw = location.hash.replace(/^#/, '');
  return raw.startsWith('/') ? raw : '/';
}

export function navigate(path) {
  if (currentPath() === path) window.dispatchEvent(new HashChangeEvent('hashchange'));
  else location.hash = path;
}

/**
 * routes: [{ pattern: RegExp, load: () => Promise<view> | view, name }]
 * onChange(name) runs after each navigation so the shell can mark the current tab.
 */
export function startRouter(outlet, routes, onChange) {
  let cleanup = null;
  let token = 0;

  async function render() {
    const mine = ++token;
    const path = currentPath();
    const route = routes.find((r) => r.pattern.test(path)) || routes[0];
    const params = (path.match(route.pattern) || []).slice(1).map(decodeURIComponent);

    try { cleanup?.(); } catch (err) { console.error('[router] cleanup failed', err); }
    cleanup = null;
    clear(outlet);
    onChange?.(route.name);

    try {
      const view = await route.load();
      if (mine !== token) return;                     // the person already moved on
      const result = await view(outlet, ...params);
      if (mine !== token) { result?.(); return; }
      cleanup = typeof result === 'function' ? result : null;
    } catch (err) {
      if (mine !== token) return;
      console.error('[router] view failed', err);
      clear(outlet).appendChild(h('div', { class: 'empty' },
        h('h1', { class: 'page-title', text: 'This page could not be opened' }),
        h('p', { text: 'Reload the app and try again. Your recordings are safe on this device.' })));
    }
    // New screen, new reading position. Focus moves to the page so keyboard and screen reader users start at the top.
    window.scrollTo(0, 0);
    outlet.focus({ preventScroll: true });
  }

  window.addEventListener('hashchange', render);
  render();
  return render;
}
