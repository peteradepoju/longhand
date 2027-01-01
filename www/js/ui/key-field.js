// A key field used in Settings and in the Transcribe panel: password input, Show toggle, Test button.
// The key is written with setSetting and is never put anywhere else on the page.
import { getSetting, setSetting } from '../core/settings.js';
import { h, nextId, messageFor, externalLink } from './dom.js';

/**
 * settingKey: 'key_groq' etc. test: async () => ({ ok, note? }) that throws UserError when the key is bad.
 * Returns { el, save } where save() stores whatever is typed and resolves to the trimmed key.
 */
export function keyField({ settingKey, label, helpUrl = '', helpLabel = 'Get a key', test, hint = '' }) {
  const id = nextId('key');
  const input = h('input', {
    class: 'input key-input', id, type: 'password', value: getSetting(settingKey) || '', placeholder: 'Paste your key here',
    autocomplete: 'off', autocapitalize: 'off', spellcheck: 'false', 'data-setting': settingKey,
  });
  const result = h('p', { class: 'key-result', role: 'status', 'aria-live': 'polite' });
  const showBtn = h('button', { type: 'button', class: 'btn btn-quiet btn-small', 'aria-pressed': 'false', 'aria-controls': id, text: 'Show' });
  const testBtn = test ? h('button', { type: 'button', class: 'btn btn-small', 'data-action': 'test-key', text: 'Test' }) : null;

  let said = 0;
  const hintEl = hint ? h('p', { class: 'hint', text: hint }) : null;
  const say = (text, kind = '') => {
    said++;
    result.textContent = text;
    result.dataset.kind = kind;
    // The hint is there for an empty field ("No key yet..."). Once a key has passed the test it would contradict the result.
    if (kind === 'ok' && hintEl) hintEl.hidden = true;
  };

  async function save() {
    const value = input.value.trim();
    if (value !== (getSetting(settingKey) || '')) {
      const before = said;
      await setSetting(settingKey, value);
      // Leaving the field and pressing Test both save. The quieter "saved" line must not replace a test
      // result that arrived while the key was being written.
      if (said === before) say(value ? 'Key saved on this device.' : 'Key removed.');
    }
    return value;
  }

  input.addEventListener('change', () => { save().catch((err) => say(messageFor(err, 'The key could not be saved.'), 'error')); });
  showBtn.addEventListener('click', () => {
    const reveal = input.type === 'password';
    input.type = reveal ? 'text' : 'password';
    showBtn.textContent = reveal ? 'Hide' : 'Show';
    showBtn.setAttribute('aria-pressed', String(reveal));
  });
  testBtn?.addEventListener('click', async () => {
    testBtn.disabled = true;
    say('Checking the key');
    try {
      if (!(await save())) { say('Paste a key first.', 'error'); return; }
      const out = await test();
      say(out?.note ? `This key works. ${out.note}` : 'This key works.', 'ok');
    } catch (err) {
      say(messageFor(err, 'The key could not be checked. Try again in a moment.'), 'error');
    } finally {
      testBtn.disabled = false;
    }
  });

  const el = h('div', { class: 'field key-field' },
    h('label', { class: 'label', for: id, text: label }),
    h('div', { class: 'key-row' }, input, showBtn, testBtn),
    hintEl,
    h('div', { class: 'key-foot' }, result, helpUrl ? externalLink(helpLabel, helpUrl) : null));
  return { el, save, input };
}
