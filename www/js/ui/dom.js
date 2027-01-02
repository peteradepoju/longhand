// Tiny DOM helpers for the whole UI. Nothing here ever parses HTML: text goes in as text nodes and values
// go in as attributes or properties, so transcript text, titles and model output can never become markup.
import { bus } from '../core/events.js';
import { icon } from './icons.js';

// Properties that must be set on the element object (attributes would not update a live control).
const PROPS = new Set(['value', 'checked', 'disabled', 'hidden', 'selected', 'open', 'indeterminate', 'htmlFor', 'tabIndex']);

/**
 * h('button', { class: 'btn', onclick: fn, 'aria-label': 'Stop' }, 'Stop')
 * Children may be strings, numbers, nodes, arrays of those, or null/false (skipped).
 */
export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else if (PROPS.has(k)) el[k] = v;
      else el.setAttribute(k, v === true ? '' : String(v));
    }
  }
  append(el, children);
  return el;
}

export function append(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

export function clear(el) {
  el.replaceChildren();
  return el;
}

/** A button with an icon and a visible label. kind: 'primary' | 'quiet' | 'danger' | '' (default outline). */
export function button(label, { kind = '', iconName = '', onclick, ...rest } = {}) {
  return h('button', { type: 'button', class: `btn${kind ? ' btn-' + kind : ''}`, onclick, ...rest },
    iconName ? icon(iconName, 18) : null, h('span', { text: label }));
}

/** Show what went wrong in plain words. UserError messages are written for people; anything else is not. */
export function messageFor(err, fallback = 'Something went wrong. Please try again.') {
  if (err?.name === 'UserError' && err.message) return err.message;
  console.error(err);
  return fallback;
}

// ---------- toasts ----------

let toastHost = null;

function host() {
  // role=status: screen readers announce each toast without stealing focus.
  if (!toastHost) toastHost = h('div', { class: 'toasts', role: 'status', 'aria-live': 'polite' });
  placeToasts();
  return toastHost;
}

/**
 * A modal dialog covers the page and makes everything outside it inert: a toast left on <body> is hidden
 * behind the dialog, cannot be pressed and is not read out. So while a dialog is open the toasts live inside
 * the topmost one, and go back to <body> when it closes.
 */
function placeToasts(leaving = null) {
  if (!toastHost) return;
  let modal = null;
  try {
    const open = [...document.querySelectorAll('dialog[open]:modal')].filter((d) => d !== leaving);
    modal = open[open.length - 1] || null;
  } catch { /* a browser without :modal keeps the toasts on the page */ }
  const home = modal || document.body;
  if (toastHost.parentNode !== home) home.appendChild(toastHost);
}

/**
 * kind: 'info' | 'success' | 'error'. action: { label, href } or { label, onclick } adds one link or button.
 * Errors stay longer because they usually need reading twice.
 */
export function toast(message, kind = 'info', { action, ms } = {}) {
  const el = h('div', { class: `toast toast-${kind}` }, h('span', { class: 'toast-text', text: message }));
  const close = () => el.remove();
  if (action?.href) {
    el.appendChild(h('a', { class: 'toast-action', href: action.href, target: '_blank', rel: 'noopener', onclick: close }, action.label));
  } else if (action?.onclick) {
    el.appendChild(h('button', { type: 'button', class: 'toast-action', onclick: () => { close(); action.onclick(); } }, action.label));
  }
  el.appendChild(h('button', { type: 'button', class: 'toast-close', 'aria-label': 'Dismiss', onclick: close }, icon('close', 16)));
  host().appendChild(el);
  const life = ms ?? (action ? 12000 : kind === 'error' ? 8000 : 4000);
  if (life > 0) setTimeout(close, life);
  return close;
}

export const toastError = (err, fallback) => toast(messageFor(err, fallback), 'error');

// Other modules may ask for a toast through the bus without importing the UI.
bus.on('toast', ({ message, kind }) => { if (message) toast(message, kind || 'info'); });

// ---------- dialogs ----------

/**
 * Opens a modal <dialog> (the browser handles focus trapping and Escape). build(close) returns the content.
 * Resolves with whatever close(value) was given, or undefined when dismissed with Escape or the backdrop.
 */
export function openDialog(build, { className = '', dismissable = true, label = '' } = {}) {
  return new Promise((resolve) => {
    const dlg = h('dialog', { class: `dialog ${className}`.trim(), 'aria-label': label || null });
    let result;
    const close = (value) => { result = value; dlg.close(); };
    append(dlg, [build(close)]);
    dlg.addEventListener('cancel', (e) => { if (!dismissable) e.preventDefault(); });
    // A click that lands on the dialog element itself is a click on the backdrop.
    dlg.addEventListener('click', (e) => { if (dismissable && e.target === dlg) close(undefined); });
    dlg.addEventListener('close', () => { placeToasts(dlg); dlg.remove(); resolve(result); });
    document.body.appendChild(dlg);
    dlg.showModal();
    if (toastHost?.childElementCount) placeToasts();   // toasts already showing stay visible above the new dialog
  });
}

/** In-page replacement for confirm(). Resolves true only when the person presses the confirm button. */
export function confirmDialog({ title, body, confirmLabel = 'Confirm', cancelLabel = 'Cancel', danger = false }) {
  return openDialog((close) => [
    h('h2', { class: 'dialog-title', text: title }),
    body ? h('p', { class: 'dialog-body', text: body }) : null,
    h('div', { class: 'dialog-actions' },
      button(cancelLabel, { kind: 'quiet', onclick: () => close(false), autofocus: true }),
      button(confirmLabel, { kind: danger ? 'danger' : 'primary', onclick: () => close(true), dataset: { confirm: '1' } })),
  ], { className: 'dialog-confirm', label: title }).then((v) => v === true);
}

// ---------- small form pieces shared by several views ----------

let uid = 0;
export const nextId = (prefix = 'f') => `${prefix}-${++uid}`;

/** A labelled control with an optional hint underneath. control must be a form element. */
export function field(label, control, hint = '') {
  const id = control.id || (control.id = nextId());
  const hintEl = hint ? h('p', { class: 'hint', id: id + '-hint' }, hint) : null;
  if (hintEl) control.setAttribute('aria-describedby', hintEl.id);
  return h('div', { class: 'field' }, h('label', { class: 'label', for: id, text: label }), control, hintEl);
}

export function select(options, value, onchange, attrs = {}) {
  const el = h('select', { class: 'input', onchange: () => onchange(el.value), ...attrs },
    options.map((o) => h('option', { value: o.value, selected: o.value === value, text: o.label })));
  el.value = value;
  return el;
}

/**
 * One choice out of a few, shown as large tappable cards or a compact segmented row.
 * options: [{ value, label, detail? }]. Real radio inputs underneath, so arrow keys and screen readers work.
 */
export function choiceGroup({ legend, name, options, value, onchange, layout = 'cards', hideLegend = false }) {
  const group = nextId(name || 'choice');
  return h('fieldset', { class: `choices choices-${layout}` },
    h('legend', { class: hideLegend ? 'visually-hidden' : 'label', text: legend }),
    h('div', { class: 'choices-row' }, options.map((o) => {
      const input = h('input', { type: 'radio', name: group, value: o.value, checked: o.value === value, onchange: () => onchange(o.value) });
      return h('label', { class: 'choice' }, input,
        h('span', { class: 'choice-body' },
          h('span', { class: 'choice-label', text: o.label }),
          o.detail ? h('span', { class: 'choice-detail', text: o.detail }) : null));
    })));
}

/** An on/off switch with its label and hint. */
export function toggle(label, checked, onchange, hint = '', attrs = {}) {
  const input = h('input', { type: 'checkbox', class: 'switch-input', role: 'switch', checked, onchange: () => onchange(input.checked), ...attrs });
  return h('label', { class: 'switch' }, input, h('span', { class: 'switch-track', 'aria-hidden': 'true' }),
    h('span', { class: 'switch-text' }, h('span', { class: 'switch-label', text: label }), hint ? h('span', { class: 'hint', text: hint }) : null));
}

export function chip(text, kind = '') {
  return h('span', { class: `chip${kind ? ' chip-' + kind : ''}`, text });
}

export function externalLink(label, href) {
  return h('a', { href, target: '_blank', rel: 'noopener noreferrer', class: 'link' }, label);
}
