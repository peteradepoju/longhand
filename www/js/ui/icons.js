// Inline SVG icons, built with DOM calls (no markup strings). One visual family: 24 px grid, 1.75 px
// rounded strokes, drawn in currentColor so they follow the text colour in light and dark mode.
const NS = 'http://www.w3.org/2000/svg';

// Each icon is a list of [element, attributes]. 'fill' marks the few shapes that are solid.
const ICONS = {
  mic: [['rect', { x: 9, y: 3, width: 6, height: 11, rx: 3 }], ['path', { d: 'M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3M8.5 21h7' }]],
  library: [['path', { d: 'M4 6h16M4 12h16M4 18h10' }]],
  settings: [['path', { d: 'M4 7h9M17 7h3M4 17h3M11 17h9' }], ['circle', { cx: 15, cy: 7, r: 2 }], ['circle', { cx: 9, cy: 17, r: 2 }]],
  help: [['circle', { cx: 12, cy: 12, r: 9 }], ['path', { d: 'M9.6 9.4a2.5 2.5 0 1 1 3.6 2.3c-.8.5-1.2 1-1.2 1.9M12 17h.01' }]],
  play: [['path', { d: 'M8 5.5v13l10.5-6.5z', fill: true }]],
  pause: [['rect', { x: 6.5, y: 5, width: 4, height: 14, rx: 1, fill: true }], ['rect', { x: 13.5, y: 5, width: 4, height: 14, rx: 1, fill: true }]],
  stop: [['rect', { x: 6, y: 6, width: 12, height: 12, rx: 2, fill: true }]],
  trash: [['path', { d: 'M5 7h14M10 7V4.5h4V7M7 7l.8 12.5h8.4L17 7M10 11v5M14 11v5' }]],
  back: [['path', { d: 'M14.5 6 8.5 12l6 6' }]],
  chevron: [['path', { d: 'm9.5 6 6 6-6 6' }]],
  download: [['path', { d: 'M12 4v11M7.5 11 12 15.5 16.5 11M5 19.5h14' }]],
  check: [['path', { d: 'm5.5 12.5 4.2 4.2L18.5 8' }]],
  close: [['path', { d: 'M6.5 6.5l11 11M17.5 6.5l-11 11' }]],
  moon: [['path', { d: 'M19.5 14.2A8 8 0 0 1 9.8 4.5a8 8 0 1 0 9.7 9.7z' }]],
  back10: [['path', { d: 'M5 5v5h5M5.6 10A7.5 7.5 0 1 1 4.5 14' }]],
  fwd10: [['path', { d: 'M19 5v5h-5M18.4 10A7.5 7.5 0 1 0 19.5 14' }]],
  copy: [['rect', { x: 8.5, y: 8.5, width: 11, height: 11, rx: 2 }], ['path', { d: 'M15.5 8.5v-2a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2' }]],
  doc: [['path', { d: 'M7 3.5h7l4 4v13H7zM14 3.5v4h4M9.8 12.5h5.4M9.8 16h5.4' }]],
  audio: [['path', { d: 'M5 10v4M9 6.5v11M13 9v6M17 5v14M21 10.5v3' }]],
  warn: [['path', { d: 'M12 4 2.8 19.5h18.4zM12 10v4.5M12 17.2h.01' }]],
};

/** icon('mic', 20) -> <svg aria-hidden="true">. Icons are decoration; the label next to them carries the meaning. */
export function icon(name, size = 20) {
  const svg = document.createElementNS(NS, 'svg');
  const set = (el, attrs) => { for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v)); };
  set(svg, {
    viewBox: '0 0 24 24', width: size, height: size, fill: 'none', stroke: 'currentColor',
    'stroke-width': 1.75, 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true', focusable: 'false', class: 'icon',
  });
  for (const [tag, attrs] of ICONS[name] || []) {
    const el = document.createElementNS(NS, tag);
    const { fill, ...rest } = attrs;
    set(el, rest);
    if (fill) set(el, { fill: 'currentColor', stroke: 'none' });
    svg.appendChild(el);
  }
  return svg;
}

/** The Longhand mark: a voice waveform that settles into lines of text. Matches www/icons/icon.svg. */
export function brandMark(size = 28) {
  const svg = document.createElementNS(NS, 'svg');
  const set = (el, attrs) => { for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v)); };
  set(svg, { viewBox: '0 0 48 48', width: size, height: size, 'aria-hidden': 'true', focusable: 'false', class: 'brand-mark' });
  const g = document.createElementNS(NS, 'g');
  set(g, { fill: 'none', stroke: 'currentColor', 'stroke-width': 3.5, 'stroke-linecap': 'round' });
  for (const d of ['M8 20v8', 'M15 13v22', 'M22 18v12', 'M29 16h11', 'M29 24h11', 'M29 32h7']) {
    const p = document.createElementNS(NS, 'path');
    p.setAttribute('d', d);
    g.appendChild(p);
  }
  svg.appendChild(g);
  return svg;
}
